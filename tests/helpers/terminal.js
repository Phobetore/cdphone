// Loaded before a command, to make it take its pipes for a terminal.
const {
  columns = 100, colours = 1, streams = ['stdout', 'stderr'], marksWrites = false,
} = JSON.parse(process.env.FAKE_TERMINAL);

for (const name of streams) {
  Object.assign(process[name], { isTTY: true, columns, rows: 30, hasColors: (count = 16) => count <= colours });
}

if (marksWrites) {
  const { stdout } = process;
  const write = stdout.write.bind(stdout);
  stdout.write = (text, ...others) => write(`${text}\f`, ...others);
}
