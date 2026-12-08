// help on a tty, like droneengage_studio's sim/ctl help: command green,
// <params>/[flags] yellow, description white; plain off a tty / NO_COLOR.
// Every help or usage screen prints through this — a raw stdout.write of a
// HELP literal loses the colours the main help shows.
const PARAM_RX = /<[^>]*>|\[[^\]]*\]|\.\.\.|--\S+/g;
export const printUsage = (doc: string) => {
  if (!process.stdout.isTTY || process.env.NO_COLOR) {
    process.stdout.write(doc);
    return;
  }
  const [green, yellow, white, reset] = ["\x1b[32m", "\x1b[33m", "\x1b[37m", "\x1b[0m"];
  const out = doc.split("\n").map((line) => {
    // "usage: <cmd>" — the label white, the command like a usage row
    const mu = /^(usage:\s+)(.*)$/.exec(line);
    if (mu)
      return `${white}${mu[1]}${reset}${green}${mu[2].replace(PARAM_RX, `${yellow}$&${green}`)}${reset}`;
    // a usage row is "  <cmd><2+ spaces><description>"
    const m = /^( {2}\S.*?)(?:( {2,})(\S.*))?$/.exec(line);
    if (!m) return line.trim() ? `${white}${line}${reset}` : line;
    const [, cmd, pad, desc] = m;
    // flag rows (-x, --x) and `default:` lines are params — yellow
    if (cmd.trimStart().startsWith("-") || (desc ?? "").startsWith("default:")) {
      return `${yellow}${cmd}${reset}${desc ? `${pad}${white}${desc}${reset}` : ""}`;
    }
    return `${green}${cmd.replace(PARAM_RX, `${yellow}$&${green}`)}${reset}${desc ? `${pad}${white}${desc}${reset}` : ""}`;
  });
  process.stdout.write(out.join("\n"));
};
