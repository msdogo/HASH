pub mod args;
#[cfg(target_os = "macos")]
pub mod aspect_mac;
pub mod binary;
#[cfg(target_os = "windows")]
pub mod embed_win;
pub mod service;
#[cfg(not(target_os = "windows"))]
pub mod stream_mac;

pub use service::{MirrorService, MirrorSession};
