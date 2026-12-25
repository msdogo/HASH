//! 设备侧 shell 参数单引号转义（与 `electron/adb/shellsafe.ts` 保持一致）。

use crate::error::E_INVALID_PATH;

/// 校验字符串是否可安全表达为 adb shell 单行命令参数（禁止 \n / \r / \0）。
pub fn is_expressible(value: &str) -> bool {
    !value.contains('\n') && !value.contains('\r') && !value.contains('\0')
}

/// POSIX 单引号转义：把内部每个 `'` 替换为 `'"'"'`。
pub fn shell_quote(value: &str) -> Result<String, &'static str> {
    if !is_expressible(value) {
        return Err(E_INVALID_PATH);
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            out.push_str("'\"'\"'");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_special_chars_and_rejects_control_chars() {
        assert_eq!(shell_quote("/sdcard/a b").unwrap(), "'/sdcard/a b'");
        assert_eq!(shell_quote("a'b").unwrap(), "'a'\"'\"'b'");
        assert_eq!(shell_quote("$(rm -rf /)").unwrap(), "'$(rm -rf /)'");
        assert_eq!(shell_quote("a\nb"), Err(E_INVALID_PATH));
        assert_eq!(shell_quote("a\0b"), Err(E_INVALID_PATH));
    }
}
