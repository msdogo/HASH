use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

use crate::error::E_BAD_ARGS;

/// 统一 IPC 返回形状（与 `src/shared/types.ts` 的 `IpcResult<T>` 逐字段一致）。
///
/// 成功：`{ "ok": true, "data": ... }`
/// 失败：`{ "ok": false, "error": "E_..." }`
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum IpcResult<T> {
    Ok { ok: bool, data: T },
    Err { ok: bool, error: String },
}

impl<T> IpcResult<T> {
    pub fn ok(data: T) -> Self {
        Self::Ok { ok: true, data }
    }

    pub fn err(code: impl Into<String>) -> Self {
        Self::Err {
            ok: false,
            error: code.into(),
        }
    }
}

/// 解析入参 JSON；任何形状或类型错误都收敛为 `E_BAD_ARGS`，绝不把原始反序列化错误穿过 IPC。
pub fn parse_payload<T: DeserializeOwned>(payload: Option<Value>) -> Result<T, &'static str> {
    let value = payload.ok_or(E_BAD_ARGS)?;
    serde_json::from_value(value).map_err(|_| E_BAD_ARGS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, Deserialize, PartialEq)]
    #[serde(rename_all = "camelCase")]
    struct SampleInput {
        download_dir: String,
    }

    #[test]
    fn serializes_ok_and_err_matching_ts_contract() {
        let ok = serde_json::to_value(IpcResult::ok("D:/dl")).unwrap();
        assert_eq!(ok, serde_json::json!({ "ok": true, "data": "D:/dl" }));

        let err = serde_json::to_value(IpcResult::<String>::err(E_BAD_ARGS)).unwrap();
        assert_eq!(err, serde_json::json!({ "ok": false, "error": "E_BAD_ARGS" }));
    }

    #[test]
    fn parse_payload_rejects_missing_or_malformed_with_bad_args() {
        assert_eq!(parse_payload::<SampleInput>(None), Err(E_BAD_ARGS));
        assert_eq!(
            parse_payload::<SampleInput>(Some(serde_json::json!({ "downloadDir": 123 }))),
            Err(E_BAD_ARGS)
        );
        let ok = parse_payload::<SampleInput>(Some(
            serde_json::json!({ "downloadDir": "C:/Downloads" }),
        ));
        assert_eq!(
            ok,
            Ok(SampleInput {
                download_dir: "C:/Downloads".into()
            })
        );
    }
}
