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

  # mbx (mr-boxington) provides a shared Cargo build cache. Use the
  # prebuilt release binary instead of building from source via the flake,
  # since there is no public binary cache for it. On update, bump version
  # and hashes from:
  # https://github.com/jdx/mr-boxington/releases/download/v${mbxVersion}/SHA256SUMS
  mbxVersion = "2.6.0";
  mbxRelease =
    if pkgs.stdenv.hostPlatform.isLinux && pkgs.stdenv.hostPlatform.isx86_64 then
      {
        target = "x86_64-unknown-linux-gnu";
        hash = "sha256-M2utKU8/uvHio5RTliKlbNIGdOFQSPMihxKb3aYgYwU=";
      }
    else if pkgs.stdenv.hostPlatform.isLinux && pkgs.stdenv.hostPlatform.isAarch64 then
      {
        target = "aarch64-unknown-linux-gnu";
        hash = "sha256-/OYord1glFGKTflUEi5wIbAS1YboBnE1qOtbLteRKrI=";
      }
    else
      throw "mbx prebuilt binary is not configured for ${pkgs.stdenv.hostPlatform.system}";

  mbx = pkgs.stdenvNoCC.mkDerivation {
    pname = "mbx";
    version = mbxVersion;

    src = pkgs.fetchurl {
      url = "https://github.com/jdx/mr-boxington/releases/download/v${mbxVersion}/mbx-${mbxRelease.target}.tar.gz";
      hash = mbxRelease.hash;
    };

    nativeBuildInputs = [ pkgs.makeWrapper ];
    sourceRoot = ".";
    dontBuild = true;

    installPhase = ''
      runHook preInstall
      install -Dm755 mbx $out/bin/mbx
      install -Dm644 LICENSE $out/share/doc/mbx/LICENSE
      install -Dm644 NOTICE $out/share/doc/mbx/NOTICE
      makeWrapper "$out/bin/mbx" "$out/libexec/mbx/cargo" \
        --set MBX_CARGO_SHIM_MODE 1 \
        --set MBX_CARGO_SHIM_PATH "$out/libexec/mbx/cargo"
      runHook postInstall
    '';

    meta = {
      description = "A build cache for Rust projects";
      homepage = "https://github.com/jdx/mr-boxington";
      license = pkgs.lib.licenses.mit;
      mainProgram = "mbx";
    };
  };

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

  # Google Stitch CLI is pure JS with a single runtime dependency (zod) and
  # is not packaged in nixpkgs, so package it directly from the npm tarballs.
  # It provides both the `stitch` and `stitch-mcp` binaries. On update, bump
  # the versions and hashes from npm.
  stitchVersion = "0.14.2";
  zodVersion = "4.6.7";

  stitchZod = pkgs.fetchurl {
    url = "https://registry.npmjs.org/zod/-/zod-${zodVersion}.tgz";
    hash = "sha256-hO/RVb7ZMnAobnk/yVG+JwtTbL1bDusRHw+jlnIB1pg=";
  };

  stitchCli = pkgs.stdenvNoCC.mkDerivation {
    pname = "stitch-cli";
    version = stitchVersion;

    src = pkgs.fetchurl {
      url = "https://registry.npmjs.org/@google/stitch/-/stitch-${stitchVersion}.tgz";
      hash = "sha256-yvrKxYj4xnqeRj7ExMf2mpjs1Lkvdct4VWiu24NZa1E=";
    };

    nativeBuildInputs = [ pkgs.makeWrapper ];
    dontUnpack = true;
    dontBuild = true;

    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib/node_modules/@google/stitch/node_modules/zod" "$out/bin"
      tar -xzf "$src" --strip-components=1 -C "$out/lib/node_modules/@google/stitch"
      tar -xzf "${stitchZod}" --strip-components=1 -C "$out/lib/node_modules/@google/stitch/node_modules/zod"
      makeWrapper "${pkgs.nodejs_24}/bin/node" "$out/bin/stitch" \
        --add-flags "$out/lib/node_modules/@google/stitch/dist/stitch.js"
      makeWrapper "${pkgs.nodejs_24}/bin/node" "$out/bin/stitch-mcp" \
        --add-flags "$out/lib/node_modules/@google/stitch/dist/mcp.js"
      runHook postInstall
    '';

    meta = {
      description = "Agent-first CLI and MCP server for Google Stitch";
      homepage = "https://stitch.withgoogle.com";
      license = pkgs.lib.licenses.asl20;
      mainProgram = "stitch";
    };
  };

  # Shared commitlint lookup for the devenv git-hooks below. Prefers this
  # worktree's node_modules, then the main checkout's (via git-common-dir)
  # so linked worktrees without their own node_modules still enforce
  # .commitlintrc.json; otherwise fails loudly instead of bypassing.
  commitlintLookup = ''
    export PATH="${
      pkgs.lib.makeBinPath [
        pkgs.nodejs_24
        pkgs.git
        pkgs.coreutils
      ]
    }:$PATH"
    bin=""
    if [ -x "$PWD/node_modules/.bin/commitlint" ]; then
      bin="$PWD/node_modules/.bin/commitlint"
    elif [ -x "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/node_modules/.bin/commitlint" ]; then
      bin="$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/node_modules/.bin/commitlint"
    else
      echo "commitlint not found; run yarn install" >&2
      exit 1
    fi
  '';

  commitlintMsg = pkgs.writeShellScript "commitlint-msg" ''
    ${commitlintLookup}
    "$bin" --edit "$1"
  '';

  commitlintPush = pkgs.writeShellScript "commitlint-push" ''
    if git rev-parse --verify origin/main >/dev/null 2>&1 && git merge-base origin/main HEAD >/dev/null 2>&1; then
      ${commitlintLookup}
      "$bin" --from origin/main
    fi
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
    ++ [
      mbx
      stitchCli
    ]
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

  # Mirrors .husky/commit-msg and .husky/pre-push for devenv users.
  # Keep .husky/ and package.json untouched for non-devenv contributors.
  git-hooks.hooks = {
    commitlint-msg = {
      enable = true;
      name = "commitlint (commit-msg)";
      entry = "${commitlintMsg}";
      language = "system";
      stages = [ "commit-msg" ];
    };
    commitlint-push = {
      enable = true;
      name = "commitlint (pre-push)";
      entry = "${commitlintPush}";
      language = "system";
      pass_filenames = false;
      always_run = true;
      stages = [ "pre-push" ];
    };
  };

  enterShell = ''
    # mbx ships its Cargo shim in libexec/mbx (not bin) so it doesn't shadow
    # Cargo. Put it first on PATH so plain `cargo`/`cargo tauri` use the cache.
    export PATH="${mbx}/libexec/mbx:$PATH"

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
