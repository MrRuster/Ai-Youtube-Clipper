fn main() {
    println!("cargo:rerun-if-env-changed=CLIPDIVE_PACKAGE_NAME");
    let package_name = std::env::var("CLIPDIVE_PACKAGE_NAME").unwrap_or_default();
    println!("cargo:rustc-env=CLIPDIVE_PACKAGE_NAME={package_name}");
    println!("cargo:rerun-if-env-changed=CLIPPER_MSIX_PUBLISHER");
    let Ok(publisher) = std::env::var("CLIPPER_MSIX_PUBLISHER") else {
        return tauri_build::build();
    };
    let publisher = publisher.replace('&', "&amp;").replace('<', "&lt;").replace('"', "&quot;");
    let manifest = format!(r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity name="{package_name}" version="0.0.0.0"/>
  <msix xmlns="urn:schemas-microsoft-com:msix.v1" publisher="{publisher}"
        packageName="{package_name}" applicationId="ClipDive"/>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
</assembly>"#);
    let windows = tauri_build::WindowsAttributes::new().app_manifest(manifest);
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("Failed to embed Windows package identity");
}
