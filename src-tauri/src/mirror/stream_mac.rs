//! macOS / Linux 嵌入式投屏桥接：`scrcpy-server` 直连 + 本地 WebSocket 视频/控制转发。
//!
//! 架构：
//! 1. 推送随包 `scrcpy-server` 到 `/data/local/tmp/scrcpy-server.jar`；
//! 2. `adb forward tcp:0 localabstract:scrcpy_<scid>` 分配临时端口；
//! 3. 通过 `adb shell app_process` 启动 `com.genymobile.scrcpy.Server`（H.264、无音频、开启控制通道）；
//! 4. 建立 Video + Control 两条 TCP 连接，解包 scrcpy 帧头后经本地 `ws://127.0.0.1:<port>/<token>`
//!    把原始 H.264 Annex-B 帧实时推送给前端 WebCodecs `<canvas>`，并把前端二进制控制包直写 Control Socket。

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, mpsc, watch};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::Message;

use crate::adb::client::configure_background_command;
use crate::device::ScreenSize;
use crate::error::{E_MIRROR_START_FAILED, E_SCRCPY_NOT_FOUND};

const REMOTE_SERVER_PATH: &str = "/data/local/tmp/scrcpy-server.jar";
const FLAG_CONFIG: u8 = 0x01;
const FLAG_KEYFRAME: u8 = 0x02;
const PTS_FLAG_CONFIG_V2: u64 = 1 << 63;
const PTS_FLAG_KEYFRAME_V2: u64 = 1 << 62;
const PTS_MASK_V2: u64 = !(PTS_FLAG_CONFIG_V2 | PTS_FLAG_KEYFRAME_V2);

// scrcpy 5.x 扩展帧头：
// - bit 63 (0x8000_0000_0000_0000) = 12 字节尺寸元数据头（无 payload）：[0x80000000: u32][width: u32][height: u32]
//   首帧前以及每次横竖屏旋转时都会发送该 12 字节头；
// - bit 62 = CONFIG (SPS/PPS)，bit 61 = KEYFRAME (IDR)。
const PTS_FLAG_META_V5: u64 = 1 << 63;
const PTS_FLAG_CONFIG_V5: u64 = 1 << 62;
const PTS_FLAG_KEYFRAME_V5: u64 = 1 << 61;
const PTS_MASK_V5: u64 = !(0xE000_0000_0000_0000);
const MAX_GOP_CACHE_FRAMES: usize = 120;
const MAX_PACKET_BYTES: usize = 16 * 1024 * 1024;

async fn wait_stop(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow() {
            return;
        }
        if rx.changed().await.is_err() {
            return;
        }
    }
}

static SCID_COUNTER: AtomicU32 = AtomicU32::new(1);

pub struct MacStreamConfig {
    pub adb_path: String,
    pub serial: String,
    pub server_path: PathBuf,
    pub server_version: String,
    pub max_size: u32,
    pub max_fps: u32,
    pub ws_token: String,
}

pub struct MacStreamHandle {
    pub ws_url: String,
    pub child: Child,
    pub adb_forward_port: u16,
}

#[derive(Default)]
struct StreamCache {
    meta: Option<(u32, u32)>,
    config_frame: Option<Vec<u8>>,
    gop_frames: Vec<Vec<u8>>,
}

/// 定位 `scrcpy-server` 文件：优先与 `scrcpy` 可执行文件同目录，其次资源目录。
pub fn locate_scrcpy_server(scrcpy_exe: &str, resource_dirs: &[PathBuf]) -> Result<PathBuf, &'static str> {
    if let Some(parent) = Path::new(scrcpy_exe).parent() {
        let sibling = parent.join("scrcpy-server");
        if sibling.is_file() {
            return Ok(sibling);
        }
    }
    for dir in resource_dirs {
        let candidate = dir.join("scrcpy").join("scrcpy-server");
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    if let Ok(env_path) = std::env::var("SCRCPY_SERVER_PATH") {
        let p = PathBuf::from(env_path);
        if p.is_file() {
            return Ok(p);
        }
    }
    Err(E_SCRCPY_NOT_FOUND)
}

fn next_scid(seed_ms: u64) -> String {
    let seq = SCID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let raw = ((seed_ms as u32) ^ seq.wrapping_mul(0x9E37_79B1)) & 0x7FFF_FFFF;
    let scid = if raw == 0 { 1 } else { raw };
    format!("{:08x}", scid)
}

async fn run_adb_short(adb: &str, args: &[&str]) -> Result<String, &'static str> {
    let mut cmd = Command::new(adb);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let out = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .map_err(|_| E_MIRROR_START_FAILED)?
        .map_err(|_| E_MIRROR_START_FAILED)?;

    if !out.status.success() {
        return Err(E_MIRROR_START_FAILED);
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub async fn remove_adb_forward(adb: &str, serial: &str, port: u16) {
    let spec = format!("tcp:{}", port);
    let _ = run_adb_short(adb, &["-s", serial, "forward", "--remove", &spec]).await;
}

/// 打包给前端 WebSocket 的二进制帧：`[flags: u8][pts_us: u64 BE][annexb_payload...]`。
pub fn encode_ws_video_frame(flags: u8, pts_us: u64, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(9 + payload.len());
    out.push(flags);
    out.extend_from_slice(&pts_us.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// 启动 `scrcpy-server` 与本地 WebSocket 转发服务。
pub async fn start_mac_stream(
    cfg: MacStreamConfig,
    seed_ms: u64,
    stop_rx: watch::Receiver<bool>,
    video_size_out: Arc<Mutex<ScreenSize>>,
    size_tx: mpsc::UnboundedSender<ScreenSize>,
) -> Result<MacStreamHandle, &'static str> {
    let server_path_str = cfg
        .server_path
        .to_str()
        .ok_or(E_SCRCPY_NOT_FOUND)?;

    // 1. 推送 scrcpy-server 到设备临时目录
    run_adb_short(
        &cfg.adb_path,
        &["-s", &cfg.serial, "push", server_path_str, REMOTE_SERVER_PATH],
    )
    .await?;

    // 2. 建立 adb 端口转发（由系统分配空闲端口）
    let scid = next_scid(seed_ms);
    let abstract_sock = format!("localabstract:scrcpy_{}", scid);
    let port_str = run_adb_short(
        &cfg.adb_path,
        &["-s", &cfg.serial, "forward", "tcp:0", &abstract_sock],
    )
    .await?;
    let adb_port: u16 = port_str.parse().map_err(|_| E_MIRROR_START_FAILED)?;

    // 3. 绑定本地 WebSocket 监听端口（先于前端打开窗口就绪）
    let listener = match TcpListener::bind("127.0.0.1:0").await {
        Ok(l) => l,
        Err(_) => {
            remove_adb_forward(&cfg.adb_path, &cfg.serial, adb_port).await;
            return Err(E_MIRROR_START_FAILED);
        }
    };
    let ws_port = listener
        .local_addr()
        .map_err(|_| E_MIRROR_START_FAILED)?
        .port();
    let ws_url = format!("ws://127.0.0.1:{}/{}", ws_port, cfg.ws_token);

    // 4. 启动设备侧 scrcpy-server（H.264，按用户所选分辨率与帧率，关闭音频，开启控制与帧元数据）
    let bitrate: u32 = if cfg.max_size == 0 || cfg.max_fps == 0 || cfg.max_fps >= 90 {
        12_000_000
    } else {
        8_000_000
    };
    let mut server_opts = format!(
        "CLASSPATH={} app_process / com.genymobile.scrcpy.Server {} scid={} log_level=info video=true audio=false control=true video_codec=h264 video_bit_rate={} tunnel_forward=true send_device_meta=true send_frame_meta=true send_dummy_byte=true",
        REMOTE_SERVER_PATH, cfg.server_version, scid, bitrate
    );
    if cfg.max_size > 0 {
        server_opts.push_str(&format!(" max_size={}", cfg.max_size));
    }
    if cfg.max_fps > 0 {
        server_opts.push_str(&format!(" max_fps={}", cfg.max_fps));
    }
    let shell_cmd = server_opts;
    let mut cmd = Command::new(&cfg.adb_path);
    cmd.args(["-s", &cfg.serial, "shell", &shell_cmd])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_background_command(&mut cmd);

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => {
            remove_adb_forward(&cfg.adb_path, &cfg.serial, adb_port).await;
            return Err(E_MIRROR_START_FAILED);
        }
    };

    let (frame_tx, _) = broadcast::channel::<Arc<Vec<u8>>>(256);
    let (meta_tx, _) = broadcast::channel::<(u32, u32)>(16);
    let (control_tx, control_rx) = mpsc::channel::<Vec<u8>>(256);
    let cache = Arc::new(Mutex::new(StreamCache::default()));

    // 后台任务 A：连接 scrcpy-server 的 Video + Control Socket 并持续解包广播
    let frame_tx_pump = frame_tx.clone();
    let meta_tx_pump = meta_tx.clone();
    let cache_pump = Arc::clone(&cache);
    let stop_pump = stop_rx.clone();
    tokio::spawn(async move {
        run_scrcpy_pump(
            adb_port,
            stop_pump,
            frame_tx_pump,
            meta_tx_pump,
            cache_pump,
            video_size_out,
            size_tx,
            control_rx,
        )
        .await;
    });

    // 后台任务 B：本地 WebSocket 服务，接受前端 MirrorWindow 连接（支持重连/重放 GOP）
    let expected_path = format!("/{}", cfg.ws_token);
    let cache_ws = Arc::clone(&cache);
    let control_tx_ws = control_tx.clone();
    let mut stop_ws = stop_rx;
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = wait_stop(&mut stop_ws) => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else {
                        break;
                    };
                    let _ = stream.set_nodelay(true);
                    let path_guard = expected_path.clone();
                    let frame_rx = frame_tx.subscribe();
                    let meta_rx = meta_tx.subscribe();
                    let cache_conn = Arc::clone(&cache_ws);
                    let ctrl_tx = control_tx_ws.clone();
                    let stop_conn = stop_ws.clone();
                    tokio::spawn(async move {
                        handle_ws_client(
                            stream,
                            path_guard,
                            cache_conn,
                            frame_rx,
                            meta_rx,
                            ctrl_tx,
                            stop_conn,
                        )
                        .await;
                    });
                }
            }
        }
    });

    Ok(MacStreamHandle {
        ws_url,
        child,
        adb_forward_port: adb_port,
    })
}

async fn connect_video_socket(
    port: u16,
    stop_rx: &mut watch::Receiver<bool>,
) -> Option<TcpStream> {
    for _ in 0..160 {
        if *stop_rx.borrow() {
            return None;
        }
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)).await {
            let _ = stream.set_nodelay(true);
            let mut dummy = [0u8; 1];
            match tokio::time::timeout(Duration::from_millis(500), stream.read_exact(&mut dummy))
                .await
            {
                Ok(Ok(_)) => return Some(stream),
                _ => {
                    // adb forward 在设备侧尚未监听时会先 accept 再立刻 EOF，稍候重试
                }
            }
        }
        tokio::select! {
            _ = wait_stop(stop_rx) => return None,
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
    }
    None
}

async fn run_scrcpy_pump(
    adb_port: u16,
    mut stop_rx: watch::Receiver<bool>,
    frame_tx: broadcast::Sender<Arc<Vec<u8>>>,
    meta_tx: broadcast::Sender<(u32, u32)>,
    cache: Arc<Mutex<StreamCache>>,
    video_size_out: Arc<Mutex<ScreenSize>>,
    size_tx: mpsc::UnboundedSender<ScreenSize>,
    mut control_rx: mpsc::Receiver<Vec<u8>>,
) {
    let Some(mut video_sock) = connect_video_socket(adb_port, &mut stop_rx).await else {
        return;
    };

    // 第二条连接：Control Socket（无 dummy byte）
    if let Ok(ctrl_sock) = TcpStream::connect(("127.0.0.1", adb_port)).await {
        let _ = ctrl_sock.set_nodelay(true);
        let (mut ctrl_read, mut ctrl_write) = ctrl_sock.into_split();
        let mut stop_ctrl_r = stop_rx.clone();
        // 持续排空设备回传消息（如剪贴板同步），避免内核接收缓冲打满导致服务端阻塞
        tokio::spawn(async move {
            let mut sink = [0u8; 4096];
            loop {
                tokio::select! {
                    _ = wait_stop(&mut stop_ctrl_r) => break,
                    r = ctrl_read.read(&mut sink) => {
                        match r {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {}
                        }
                    }
                }
            }
        });

        let mut stop_ctrl_w = stop_rx.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = wait_stop(&mut stop_ctrl_w) => break,
                    msg = control_rx.recv() => {
                        let Some(bytes) = msg else { break };
                        if ctrl_write.write_all(&bytes).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });
    }

    // 读 64 字节设备名 + 4 字节 codec_id + 8 字节（v2/v3: w,h）或 12 字节（v5: flags 0x80000000, w, h）
    let mut header = [0u8; 76];
    if video_sock.read_exact(&mut header).await.is_err() {
        return;
    }
    let field1 = u32::from_be_bytes([header[68], header[69], header[70], header[71]]);
    let field2 = u32::from_be_bytes([header[72], header[73], header[74], header[75]]);
    let (is_v5, width, height) = if (field1 & 0x8000_0000) != 0 {
        let mut h_bytes = [0u8; 4];
        if video_sock.read_exact(&mut h_bytes).await.is_err() {
            return;
        }
        (true, field2, u32::from_be_bytes(h_bytes))
    } else {
        (false, field1, field2)
    };
    if width > 0 && height > 0 {
        if let Ok(mut vs) = video_size_out.lock() {
            *vs = ScreenSize { width, height };
        }
        if let Ok(mut c) = cache.lock() {
            c.meta = Some((width, height));
        }
        let _ = meta_tx.send((width, height));
    }

    // 持续读取视频包：8 字节 pts_and_flags + 4 字节 packet_size + payload
    let mut pkt_hdr = [0u8; 12];
    loop {
        let read_hdr = tokio::select! {
            _ = wait_stop(&mut stop_rx) => break,
            r = video_sock.read_exact(&mut pkt_hdr) => r,
        };
        if read_hdr.is_err() {
            break;
        }

        let pts_and_flags = u64::from_be_bytes([
            pkt_hdr[0], pkt_hdr[1], pkt_hdr[2], pkt_hdr[3], pkt_hdr[4], pkt_hdr[5], pkt_hdr[6],
            pkt_hdr[7],
        ]);
        let pkt_size_u32 = u32::from_be_bytes([pkt_hdr[8], pkt_hdr[9], pkt_hdr[10], pkt_hdr[11]]);

        // scrcpy 5.x 横竖屏旋转时会在流中插入 12 字节尺寸元数据（无后续 payload）：
        // [0x80000000: u32][new_width: u32][new_height: u32]
        if is_v5 && (pts_and_flags & PTS_FLAG_META_V5) != 0 {
            let new_w = (pts_and_flags & 0xFFFF_FFFF) as u32;
            let new_h = pkt_size_u32;
            if new_w > 0 && new_h > 0 {
                let next_sz = ScreenSize {
                    width: new_w,
                    height: new_h,
                };
                if let Ok(mut vs) = video_size_out.lock() {
                    *vs = next_sz;
                }
                if let Ok(mut c) = cache.lock() {
                    c.meta = Some((new_w, new_h));
                    c.gop_frames.clear();
                }
                let _ = meta_tx.send((new_w, new_h));
                let _ = size_tx.send(next_sz);
            }
            continue;
        }

        let pkt_size = pkt_size_u32 as usize;
        if pkt_size == 0 || pkt_size > MAX_PACKET_BYTES {
            break;
        }

        let mut payload = vec![0u8; pkt_size];
        if video_sock.read_exact(&mut payload).await.is_err() {
            break;
        }

        let (is_config, is_key, pts_us) = if is_v5 {
            (
                (pts_and_flags & PTS_FLAG_CONFIG_V5) != 0,
                (pts_and_flags & PTS_FLAG_KEYFRAME_V5) != 0,
                pts_and_flags & PTS_MASK_V5,
            )
        } else {
            (
                (pts_and_flags & PTS_FLAG_CONFIG_V2) != 0,
                (pts_and_flags & PTS_FLAG_KEYFRAME_V2) != 0,
                pts_and_flags & PTS_MASK_V2,
            )
        };
        let mut flags = 0u8;
        if is_config {
            flags |= FLAG_CONFIG;
        }
        if is_key {
            flags |= FLAG_KEYFRAME;
        }

        let wire = encode_ws_video_frame(flags, pts_us, &payload);
        if let Ok(mut c) = cache.lock() {
            if is_config {
                c.config_frame = Some(wire.clone());
            } else if is_key {
                c.gop_frames.clear();
                c.gop_frames.push(wire.clone());
            } else if !c.gop_frames.is_empty() && c.gop_frames.len() < MAX_GOP_CACHE_FRAMES {
                c.gop_frames.push(wire.clone());
            }
        }
        let _ = frame_tx.send(Arc::new(wire));
    }
}

async fn handle_ws_client(
    stream: TcpStream,
    expected_path: String,
    cache: Arc<Mutex<StreamCache>>,
    mut frame_rx: broadcast::Receiver<Arc<Vec<u8>>>,
    mut meta_rx: broadcast::Receiver<(u32, u32)>,
    control_tx: mpsc::Sender<Vec<u8>>,
    mut stop_rx: watch::Receiver<bool>,
) {
    let ws = match tokio_tungstenite::accept_hdr_async(
        stream,
        move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
            if req.uri().path() == expected_path {
                Ok(resp)
            } else {
                let mut err = ErrorResponse::new(Some("Forbidden".into()));
                *err.status_mut() = StatusCode::FORBIDDEN;
                Err(err)
            }
        },
    )
    .await
    {
        Ok(ws) => ws,
        Err(_) => return,
    };

    let (mut ws_write, mut ws_read) = ws.split();

    // 先重放已缓存的元数据、SPS/PPS 与当前 GOP，保证前端一连上立刻出图
    let (init_meta, init_config, init_gop) = match cache.lock() {
        Ok(c) => (c.meta, c.config_frame.clone(), c.gop_frames.clone()),
        Err(_) => (None, None, Vec::new()),
    };
    if let Some((w, h)) = init_meta {
        let json = format!(r#"{{"type":"meta","width":{},"height":{},"codec":"h264"}}"#, w, h);
        if ws_write.send(Message::Text(json.into())).await.is_err() {
            return;
        }
    }
    if let Some(cfg_bytes) = init_config {
        if ws_write.send(Message::Binary(cfg_bytes.into())).await.is_err() {
            return;
        }
    }
    for gop_frame in init_gop {
        if ws_write.send(Message::Binary(gop_frame.into())).await.is_err() {
            return;
        }
    }

    loop {
        tokio::select! {
            _ = wait_stop(&mut stop_rx) => {
                let _ = ws_write.send(Message::Close(None)).await;
                break;
            }
            meta = meta_rx.recv() => {
                if let Ok((w, h)) = meta {
                    let json = format!(r#"{{"type":"meta","width":{},"height":{},"codec":"h264"}}"#, w, h);
                    if ws_write.send(Message::Text(json.into())).await.is_err() {
                        break;
                    }
                }
            }
            frame = frame_rx.recv() => {
                match frame {
                    Ok(bytes) => {
                        if ws_write.send(Message::Binary(bytes.as_ref().clone().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = ws_read.next() => {
                match incoming {
                    Some(Ok(Message::Binary(data))) => {
                        let _ = control_tx.try_send(data.to_vec());
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = ws_write.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_ws_video_frame_header_and_payload() {
        let wire = encode_ws_video_frame(FLAG_CONFIG | FLAG_KEYFRAME, 123_456, &[0, 0, 0, 1, 0x67]);
        assert_eq!(wire.len(), 9 + 5);
        assert_eq!(wire[0], 0x03);
        assert_eq!(u64::from_be_bytes(wire[1..9].try_into().unwrap()), 123_456);
        assert_eq!(&wire[9..], &[0, 0, 0, 1, 0x67]);
    }

    #[test]
    fn generates_nonzero_8char_hex_scid() {
        let a = next_scid(0);
        let b = next_scid(0);
        assert_eq!(a.len(), 8);
        assert_eq!(b.len(), 8);
        assert_ne!(a, b);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    /// 实机端到端验证（需连接 USB 设备，手动 `--ignored` 运行）。
    #[tokio::test]
    #[ignore]
    async fn live_device_scrcpy_stream_and_control() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
        let adb = root.join("resources/platform-tools/adb");
        let server = root.join("resources/scrcpy/scrcpy-server");
        assert!(adb.is_file(), "missing bundled adb");
        assert!(server.is_file(), "missing bundled scrcpy-server");

        let out = run_adb_short(adb.to_str().unwrap(), &["devices"])
            .await
            .expect("adb devices failed");
        let serial = out
            .lines()
            .skip(1)
            .find_map(|l| {
                let mut parts = l.split_whitespace();
                let s = parts.next()?;
                let st = parts.next()?;
                (st == "device").then(|| s.to_string())
            })
            .expect("no online device attached");

        let (stop_tx, stop_rx) = watch::channel(false);
        let (size_tx, _size_rx) = mpsc::unbounded_channel();
        let video_size = Arc::new(Mutex::new(ScreenSize { width: 0, height: 0 }));
        let mut handle = start_mac_stream(
            MacStreamConfig {
                adb_path: adb.to_str().unwrap().to_string(),
                serial: serial.clone(),
                server_path: server,
                server_version: "5.0.1".to_string(),
                max_size: 1920,
                max_fps: 60,
                ws_token: "live-test-tok".to_string(),
            },
            123456,
            stop_rx,
            Arc::clone(&video_size),
            size_tx,
        )
        .await
        .expect("start_mac_stream failed");

        println!("WS URL: {}, adb_port: {}", handle.ws_url, handle.adb_forward_port);

        // 1. 验证错误 token 被 403 拒绝
        let bad_url = handle.ws_url.replace("live-test-tok", "wrong-tok");
        assert!(tokio_tungstenite::connect_async(&bad_url).await.is_err());

        // 2. 正确 token 连接并读取 meta + config + keyframe + delta frames
        let (mut ws, _) = tokio_tungstenite::connect_async(&handle.ws_url)
            .await
            .expect("ws connect failed");

        let mut got_meta = false;
        let mut got_config = false;
        let mut got_keyframe = false;
        let mut video_frames = 0usize;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline && !(got_meta && got_config && got_keyframe && video_frames >= 3) {
            let next = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("timed out waiting for ws frame");
            match next {
                Some(Ok(Message::Text(txt))) => {
                    println!("META: {}", txt);
                    if txt.contains("\"type\":\"meta\"") {
                        got_meta = true;
                    }
                }
                Some(Ok(Message::Binary(bin))) => {
                    assert!(bin.len() > 9);
                    let flags = bin[0];
                    let pts = u64::from_be_bytes(bin[1..9].try_into().unwrap());
                    let payload = &bin[9..];
                    if (flags & FLAG_CONFIG) != 0 {
                        got_config = true;
                        println!(
                            "CONFIG: {} bytes, first 12 bytes = {:02x?}",
                            payload.len(),
                            &payload[..payload.len().min(12)]
                        );
                    } else {
                        if (flags & FLAG_KEYFRAME) != 0 {
                            got_keyframe = true;
                            println!("KEYFRAME: {} bytes, pts={}", payload.len(), pts);
                        } else {
                            println!("DELTA: {} bytes, pts={}", payload.len(), pts);
                        }
                        video_frames += 1;
                    }
                }
                other => panic!("unexpected ws message: {:?}", other),
            }
        }

        // 3. 发送一条无害的控制消息（screen-on / wake 或空移动验证控制通道畅通）
        let mut touch_up = [0u8; 32];
        touch_up[0] = 2;
        touch_up[1] = 1; // ACTION_UP
        ws.send(Message::Binary(touch_up.to_vec().into()))
            .await
            .expect("send control failed");

        assert!(got_meta, "did not receive meta");
        assert!(got_config, "did not receive SPS/PPS config");
        assert!(got_keyframe, "did not receive H.264 keyframe");
        assert!(video_frames >= 3, "received too few frames: {}", video_frames);

        // 4. 优雅停止并清理
        let _ = stop_tx.send(true);
        let _ = handle.child.kill().await;
        let _ = handle.child.wait().await;
        remove_adb_forward(adb.to_str().unwrap(), &serial, handle.adb_forward_port).await;
    }
}
