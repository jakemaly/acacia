import { synchronousDiagnostic } from "../execution/synchronous-diagnostic.js";

for (let i = 0; i < 10_000; i++) synchronousDiagnostic("fixture", "flood", () => {});
process.stdout.write("finished\n");
