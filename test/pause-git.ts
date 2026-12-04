// Test only. Run a kb command with `bun --preload test/pause-git.ts` to hold it at one git call.
//
// KB_PAUSE is "before:<git command>" or "after:<git command>", with an optional ":<word>" that the call must have. KB_PAUSE_MARK is a file that the
// process writes when it reaches that call. The process then waits until the file KB_PAUSE_RELEASE
// exists. The test can run other kb commands in that time, or kill the process.
import { existsSync, writeFileSync } from "node:fs";

const [when, command, needs] = (process.env.KB_PAUSE ?? "").split(":");
const { KB_PAUSE_MARK: mark, KB_PAUSE_RELEASE: release } = process.env;

if ((when === "before" || when === "after") && command && mark && release) {
  const spawnSync = Bun.spawnSync.bind(Bun);
  let paused = false;
  const hold = () => {
    if (paused) return;
    paused = true;
    writeFileSync(mark, "paused");
    while (!existsSync(release)) Bun.sleepSync(20);
  };
  // @ts-expect-error: the wrapper keeps the call signature that kb uses
  Bun.spawnSync = (cmd: unknown, ...rest: unknown[]) => {
    const words = Array.isArray(cmd) ? (cmd as string[]) : [];
    const tail = words.slice(3);
    // `-c key=value` comes before the command, and its value is not the command.
    const first = tail.find((word, i) => !word.startsWith("-") && tail[i - 1] !== "-c");
    const hit = words[0] === "git" && first === command && (!needs || words.includes(needs));
    if (hit && when === "before") hold();
    const result = (spawnSync as (...args: unknown[]) => unknown)(cmd, ...rest);
    if (hit && when === "after") hold();
    return result;
  };
}
