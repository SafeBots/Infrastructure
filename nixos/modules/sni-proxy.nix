# Measured SNI front door. The image is built locally from pinned source;
# never pull a mutable tag or fall back to the host runtime.
{ config, pkgs, lib, ... }:
let
  docker = "${pkgs.docker}/bin/docker";
  proxyBin = pkgs.pkgsStatic.stdenv.mkDerivation {
    pname = "qbix-sni-proxy";
    version = "0.2.0";
    src = ../../vendor/qbix-proxy;
    buildPhase = ''
      sed -i "s/^\tstrip /\t$STRIP /" Makefile
      make static SHELL="${pkgs.bash}/bin/bash" CC_MUSL="$CC"
    '';
    installPhase = ''
      mkdir -p $out/bin
      cp build/qbixproxy-static $out/bin/sni-proxy
    '';
  };
  image = pkgs.dockerTools.buildImage {
    name = "safebox-sni-proxy";
    tag = "measured";
    copyToRoot = proxyBin;
    config = {
      Entrypoint = [ "/bin/sni-proxy" ];
      Cmd = [ "--sni-mode" "--sni-routes=/routes/routes.json" "--host=0.0.0.0" "--port=8443" ];
      User = "65532:65532";
    };
  };
  name = "safebox-sni-proxy";
in {
  virtualisation.docker.daemon.settings.runtimes.runsc.path = "${pkgs.gvisor}/bin/runsc";
  # Writable state is outside the immutable Nix store. Only the trusted
  # operator should atomically replace routes.json; the sandbox reads it.
  systemd.tmpfiles.rules = [
    "d /var/lib/safebox/sni-proxy 0755 root root -"
    ''f /var/lib/safebox/sni-proxy/routes.json 0644 root root - {}''
  ];
  systemd.services.safebox-sni-proxy = {
    description = "Safebox SNI proxy (gVisor)";
    wantedBy = [ "multi-user.target" ];
    after = [ "network-online.target" "docker.service" "systemd-tmpfiles-setup.service" ];
    wants = [ "network-online.target" ];
    requires = [ "docker.service" ];
    serviceConfig = {
      Type = "simple";
      Restart = "on-failure";
      RestartSec = 5;
      TimeoutStopSec = 30;
      ExecStartPre = [
        "-${docker} rm -f ${name}"
        "${docker} load -i ${image}"
      ];
      ExecStart = "${docker} run --rm --name ${name} --runtime=runsc --pull=never --network=bridge --publish=443:8443 --read-only --cap-drop=ALL --security-opt=no-new-privileges --user=65532:65532 --pids-limit=128 --mount=type=bind,source=/var/lib/safebox/sni-proxy,target=/routes,readonly safebox-sni-proxy:measured";
      ExecReload = "${docker} kill --signal=HUP ${name}";
      ExecStop = "${docker} stop -t 10 ${name}";
    };
  };
  networking.firewall.allowedTCPPorts = [ 443 ];
  # No broad sudo grant. A trusted operator reloads via systemctl reload.
}
