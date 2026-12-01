use flate2::{Compression, write::GzEncoder};
use std::{env, fs, io::Write, path::Path};

fn main() {
    let root = Path::new("web/dist");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut files = Vec::new();
    collect(root, root, &mut files);
    files.sort();
    let out = env::var_os("OUT_DIR").expect("OUT_DIR");
    let out = Path::new(&out);
    let mut generated = String::from("static WEB_ASSETS: &[Asset] = &[\n");
    for (index, file) in files.into_iter().enumerate() {
        let relative = file
            .strip_prefix(root)
            .expect("asset under dist")
            .to_string_lossy()
            .replace('\\', "/");
        let path = file.canonicalize().expect("canonical asset path");
        println!("cargo:rerun-if-changed={}", path.display());
        let extension = file
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("");
        let mime = match extension {
            "html" => "text/html; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "svg" => "image/svg+xml",
            "json" => "application/json",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "ico" => "image/x-icon",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            "ttf" => "font/ttf",
            "wasm" => "application/wasm",
            "txt" => "text/plain; charset=utf-8",
            _ => "application/octet-stream",
        };
        // Vite emits fingerprinted bundles under assets/. Stable URLs live outside it.
        let gzip = if relative.starts_with("assets/") && matches!(extension, "js" | "mjs" | "css") {
            let bytes = fs::read(&path).expect("read asset for gzip");
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(&bytes).expect("compress asset");
            let compressed = encoder.finish().expect("finish gzip asset");
            if compressed.len() < bytes.len() {
                let variant = out.join(format!("web-asset-{index}.gz"));
                fs::write(&variant, compressed).expect("write gzip asset");
                format!("Some(include_bytes!({variant:?}))")
            } else {
                "None".to_owned()
            }
        } else {
            "None".to_owned()
        };
        generated.push_str(&format!(
            "    Asset {{ name: {relative:?}, identity: include_bytes!({path:?}), mime: {mime:?}, gzip: {gzip} }},\n",
        ));
    }
    generated.push_str("];\n");
    fs::write(out.join("web_assets.rs"), generated).expect("write generated asset table");
}

fn collect(root: &Path, dir: &Path, files: &mut Vec<std::path::PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect(root, &path, files);
        } else if path.is_file() {
            files.push(path);
        }
    }
    let _ = root;
}
