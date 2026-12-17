// The job runner uses POSIX process groups, tar and checksums. Run it on Windows
// with Cygwin; native programs (including powershell.exe) run on the Windows guest.
export const WINDOWS_SETUP = String.raw`
$ErrorActionPreference = 'Stop'
$setup = Join-Path $env:TEMP 'setup-x86_64.exe'
Invoke-WebRequest -UseBasicParsing https://cygwin.com/setup/setup-2.941.x86_64.exe -OutFile $setup
if ((Get-FileHash $setup -Algorithm SHA512).Hash -ne '9bbbd4de497842446af58af875590ace5d8fa3c557cd7e27328569dfa68e58213da1cc1a6fb7102d4f0f01be38e0b92c6fa74f61b6eb7351a0481ca4bd9e8781') { throw 'Unexpected Cygwin installer checksum' }
$p = Start-Process $setup -ArgumentList '-q -B -n -N -d -R C:\cygwin64 -s https://mirrors.kernel.org/sourceware/cygwin/ -P bash,coreutils,util-linux,git,tar,gzip,gawk,findutils,curl,ca-certificates' -PassThru -Wait
if ($p.ExitCode -ne 0) { throw 'Cygwin setup failed' }
$node = Join-Path $env:TEMP 'node.zip'
Invoke-WebRequest -UseBasicParsing https://nodejs.org/dist/v24.11.1/node-v24.11.1-win-x64.zip -OutFile $node
if ((Get-FileHash $node -Algorithm SHA256).Hash -ne '5355ae6d7c49eddcfde7d34ac3486820600a831bf81dc3bdca5c8db6a9bb0e76') { throw 'Unexpected Node.js checksum' }
Expand-Archive $node -DestinationPath C:\cygwin64\opt -Force
& C:\cygwin64\bin\bash.exe -lc 'mkdir -p /home/daytona /root /workspace /data/home && command -v setsid && command -v sha256sum'
exit $LASTEXITCODE`;

export const WINDOWS_BASH = "C:\\cygwin64\\bin\\bash.exe";

export function powershell(script: string) {
  return [
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  ];
}

export function windowsPath(path: string) {
  return `C:/cygwin64${path}`;
}

/** A Bash script that runs `command` in `cwd` with the Cygwin tools first on PATH. */
export function windowsScript(command: string, cwd = "/home/daytona") {
  return `export HOME=/home/daytona PATH="/home/daytona/.local:/opt/node-v24.11.1-win-x64:/usr/local/bin:/usr/bin:$PATH"
cd '${cwd.replaceAll("'", "'\\''")}' || exit 1
${command}`;
}
