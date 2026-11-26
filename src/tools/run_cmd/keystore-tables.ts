export const KEYSTORE_ALWAYS_EXES = new Set(["kwallet-query", "kwalletcli"]);
export const KEYSTORE_ARG_EXES = new Set(["vaultcmd"]);
export const POWERSHELL_EXES = new Set(["powershell", "pwsh"]);
export const POWERSHELL_NEEDLES = [
  "storedcredential",
  "credentialmanager",
  "get-credential",
  "get-storedcredential",
  "import-clixml",
  "securestring",
  "convertfrom-securestring",
  "passwordvault",
  "windows.security.credentials",
  "credread",
  "credenum",
  "protecteddata",
  "unprotect",
  "dpapi",
];
export const POWERSHELL_SCRIPT_FLAGS = new Set(["command", "c", "file", "f"]);
export const POWERSHELL_FILE_FLAGS = new Set(["file", "f"]);
export const POWERSHELL_VALUE_FLAGS = new Set([
  "executionpolicy",
  "windowstyle",
  "workingdirectory",
  "configurationname",
  "configurationfile",
  "inputformat",
  "outputformat",
  "psconsolefile",
]);
export const POWERSHELL_ENCODED_PARAMS = ["encodedcommand", "encodedarguments"];
export const POWERSHELL_ENCODED_ALIASES = new Set(["ec", "ea"]);
export const SECURITY_READ_SUBCOMMANDS = new Set([
  "find-generic-password",
  "find-internet-password",
  "dump-keychain",
  "export",
]);
export const SECRET_TOOL_READ_SUBCOMMANDS = new Set(["lookup", "search", "clear"]);
export const SECRET_SERVICE_EXES = new Set(["gdbus", "dbus-send", "busctl", "qdbus"]);
export const SECRET_SERVICE_NEEDLE = "org.freedesktop.secrets";
export const KEYMGR_NEEDLE = "keymgr";
export const CERTUTIL_STORE_FLAGS = new Set(["store", "exportpfx", "viewstore", "repairstore"]);
export const INLINE_CODE_NEEDLES = [
  "bun.secrets",
  "secrets.get",
  "keyring",
  "keytar",
  "credread",
  "passwordvault",
  "secret-tool",
  "org.freedesktop.secrets",
  "secretstorage",
  "libsecret",
  "vaultcmd",
  "keymgr",
  "storedcredential",
  "protecteddata",
  "credentialmanager",
];
export const INLINE_SECURITY_SUBCOMMANDS = ["find-generic-password", "find-internet-password", "dump-keychain"];
export const XARGS_VALUE_FLAGS = new Set([
  "-n",
  "--max-args",
  "-I",
  "--replace",
  "-d",
  "--delimiter",
  "-a",
  "--arg-file",
  "-P",
  "--max-procs",
  "-s",
  "--max-chars",
  "-E",
  "-l",
  "--max-lines",
]);
export const WRAPPER_EXES = new Set(["sudo", "doas", "su", "runuser", "sg", "setsid", "stdbuf", "chroot"]);
export const WRAPPER_VALUE_FLAGS = new Set([
  "-u",
  "--user",
  "--userspec",
  "-g",
  "--group",
  "--groups",
  "-U",
  "--other-user",
  "-p",
  "--prompt",
  "-D",
  "--chdir",
  "-r",
  "--role",
  "-t",
  "--type",
  "-C",
  "--close-from",
  "-h",
  "--host",
  "-T",
  "--command-timeout",
  "-s",
  "--shell",
  "-i",
  "--input",
  "-o",
  "--output",
  "-e",
  "--error",
  "--skip-chdir",
]);
export const SCRIPT_FLAGS = new Set(["-c", "--command"]);
export const STRACE_VALUE_FLAGS = new Set([
  "-o",
  "--output",
  "-e",
  "-E",
  "-p",
  "-u",
  "--username",
  "-a",
  "--abbrev",
  "-s",
  "--string-limit",
  "-P",
  "--trace-path",
  "-k",
  "--stack-traces",
  "-U",
  "--summary",
  "-w",
  "--summary-width",
  "-x",
  "--strings-in-hex",
  "-y",
  "--decode-fds",
  "-D",
  "--daemonize",
  "-I",
  "--interruptible",
]);
export const START_SKIP_FLAGS = new Set(["/b", "/wait", "/min"]);
