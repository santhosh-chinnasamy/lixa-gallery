{ pkgs, ... }:

let
  libraries = with pkgs; [
    webkitgtk_4_1
    gtk3
    cairo
    gdk-pixbuf
    glib
    dbus
    openssl
    librsvg
    sqlite
  ];

  # tauri-driver is the WebDriver intermediary required by e2e/run.sh. It is
  # not packaged in nixpkgs, so build it from the crates.io 2.2.0 tarball.
  # The crate ships a Cargo.lock (and declares rust-version 1.92, satisfied
  # by nixpkgs' rustPlatform), so fetchCrate suffices without fetching the
  # whole tauri workspace from GitHub. Note the fetchCrate hash is of the
  # *unpacked* tree: the .crate file itself hashes to
  # sha256 e30cb8c0fed79ad2b125538070ab988296d72dfb67db7acfb2c53a020b26ad31
  # (SRI sha256-4wy4wP7XmtKxJVOAcKuYgpbXLftn23rPssU6AgsmrTE=), which fetchCrate
  # rejects in favour of the unpacked-tree hash below.
  tauriDriverVersion = "2.2.0";

  tauriDriverRaw = pkgs.rustPlatform.buildRustPackage {
    pname = "tauri-driver";
    version = tauriDriverVersion;

    src = pkgs.fetchCrate {
      pname = "tauri-driver";
      version = tauriDriverVersion;
      hash = "sha256-zghidiy86BcJM/scEvX5W5P+g0+rGQEVh2bo8FSs0y8=";
    };

    cargoHash = "sha256-p4RZTjfFhz+mdsw16egKMLdra7wceuXZjZo7osCR7BM=";

    # No tests upstream; also avoids a check phase that could need a display.
    doCheck = false;

    meta = {
      description = "WebDriver server for Tauri applications";
      homepage = "https://tauri.app";
      license = with pkgs.lib.licenses; [
        asl20
        mit
      ];
      mainProgram = "tauri-driver";
    };
  };

  # Upstream tauri-driver 2.2.0 has no --version flag (it exits 1 with
  # "unused arguments left: [\"--version\"]"); wrap the real binary so
  # `tauri-driver --version` works as expected. All other invocations are
  # delegated unchanged via exec, so process/signal semantics are preserved.
  tauriDriver = pkgs.writeShellScriptBin "tauri-driver" ''
    for arg in "$@"; do
      if [[ $arg == "--version" || $arg == "-V" ]]; then
        echo "tauri-driver ${tauriDriverVersion}"
        exit 0
      fi
    done
    exec "${tauriDriverRaw}/bin/tauri-driver" "$@"
  '';
in
{
  # Language toolchains
  languages.rust.enable = true;
  languages.javascript = {
    enable = true;
    npm.enable = true;
    yarn.enable = true;
  };

  # Tauri v2 build and runtime dependencies
  packages =
    with pkgs;
    [
      pkg-config
      gobject-introspection
      cargo-tauri
      makeWrapper
    ]
    ++ libraries
    # e2e/run.sh prerequisites (Xvfb/openbox session, xdotool/xclip/import
    # helpers, pgrep via procps) and e2e/lib/*.py Python dependencies
    # (matplotlib for chart.py, pyatspi/pygobject3 for choose_dir.py).
    ++ [
      xvfb
      openbox
      xdotool
      xclip
      imagemagick
      procps
      at-spi2-core
      (python3.withPackages (
        ps: with ps; [
          matplotlib
          pyatspi
          pygobject3
        ]
      ))
      tauriDriver
    ];

  scripts = {
    build-frontend.exec = "yarn build";
    dev-tauri.exec = "cargo tauri dev";
    build-tauri.exec = "cargo tauri build";
  };

  enterShell = ''
    export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath libraries}:$LD_LIBRARY_PATH"
    export XDG_DATA_DIRS="${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}:${pkgs.gtk3}/share/gsettings-schemas/${pkgs.gtk3.name}:$XDG_DATA_DIRS"
    # WebKit's WebProcess aborts with "Could not create default EGL display:
    # EGL_BAD_PARAMETER" unless glvnd can find an EGL vendor ICD. Point it at
    # the dev shell's own Mesa, which matches this shell's glibc. The host's
    # /run/opengl-driver Mesa is built against the system glibc and fails to
    # load inside the shell.
    export __EGL_VENDOR_LIBRARY_FILENAMES="${pkgs.mesa}/share/glvnd/egl_vendor.d/50_mesa.json"
    # pyatspi (e2e/lib/choose_dir.py) loads the Atspi typelib at import time;
    # provide it (and the GLib/gobject-introspection typelibs it depends on)
    # via GI_TYPELIB_PATH, as pygobject3 does not bundle Atspi.
    export GI_TYPELIB_PATH="${pkgs.at-spi2-core}/lib/girepository-1.0:${pkgs.gobject-introspection}/lib/girepository-1.0:${pkgs.lib.getOutput "out" pkgs.glib}/lib/girepository-1.0:$GI_TYPELIB_PATH"
  '';
}
