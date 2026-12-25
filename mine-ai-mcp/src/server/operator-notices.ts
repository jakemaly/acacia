export interface OperatorNotices {
  stdout(line: string): void;
  stderr(line: string): void;
}

export const processNotices: OperatorNotices = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};
