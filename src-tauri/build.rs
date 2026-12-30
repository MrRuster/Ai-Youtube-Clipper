fn main() {
    println!("cargo:rerun-if-env-changed=CLIPPER_MSIX_PUBLISHER");
    let Ok(publisher) = std::env::var("CLIPPER_MSIX_PUBLISHER") else {
        return tauri_build::build();
    };
    let publisher = publisher.replace('&', "&amp;").replace('<', "&lt;").replace('"', "&quot;");
    let manifest = format!(r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity name="MrRust.ClipDive" version="0.0.0.0"/>
  <msix xmlns="urn:schemas-microsoft-com:msix.v1" publisher="{publisher}"
        packageName="MrRust.ClipDive" applicationId="ClipDive"/>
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
