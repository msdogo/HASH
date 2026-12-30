fn main() {
    #[cfg(target_os = "windows")]
    {
        println!("cargo:rerun-if-changed=../../resources/icon.ico");
        let mut res = winresource::WindowsResource::new();
        let icon = std::path::Path::new("../../resources/icon.ico");
        if icon.exists() {
            res.set_icon(icon.to_str().unwrap_or("../../resources/icon.ico"));
        }
        res.set("ProductName", "HASH");
        res.set("FileDescription", "HASH - Pure-Rust ADB File Manager & Scrcpy Mirror");
        if let Err(err) = res.compile() {
            println!("cargo:warning=failed to compile Windows icon/version resources: {}", err);
        }
    }
}
