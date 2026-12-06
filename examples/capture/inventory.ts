import { stdin, stdout } from "node:process";

let selected = "Apples";

function redraw(): void {
  const size = `${String(stdout.columns)}x${String(stdout.rows)}`;
  const details = (stdout.columns ?? 0) < 30 ? "in stock" : "12 in stock";
  stdout.write(
    `\u001b[2J\u001b[HInventory\r\n${size}\r\n> ${selected}: ${details}\r\n`,
  );
}

stdin.setRawMode(true);
stdin.on("data", (keys: Buffer) => {
  if (keys.includes(0x6e)) {
    selected = "茶";
    redraw();
  }
});
process.on("SIGWINCH", redraw);
stdout.write("\u001b[?1049h");
redraw();
