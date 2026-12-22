// One glob -> RegExp for the whole codebase. Two dialects: path mode (default) keeps `*`
// inside a segment and makes `**/` zero or more directories, on `/`-separated input;
// text mode lets `*` match anything (`curl*` must match `curl https://x`).
export function globToRegExp(glob: string, opts: { pathMode?: boolean } = {}): RegExp {
  const pathMode = opts.pathMode !== false;
  const star = pathMode ? "[^/]*" : ".*";
  const question = pathMode ? "[^/]" : ".";
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (pathMode && glob[i + 1] === "/") {
          re += "(?:.*/)?";
          i++;
        } else {
          re += ".*";
        }
      } else {
        re += star;
      }
    } else if (ch === "?") {
      re += question;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`^${re}$`);
}
