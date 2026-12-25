import { missingWorkerKeys } from "./config/index.js";
import { describeAdapterBoundary, SIGNED_OFF_ADAPTER } from "./provider/index.js";

const command = process.argv[2] ?? "check";

if (command === "check") {
  const missing = missingWorkerKeys();
  if (missing.length > 0) {
    console.error(`worker check: config incomplete (${missing.join(", ")})`);
    console.error(`adapter boundary: ${SIGNED_OFF_ADAPTER}`);
    process.exit(1);
  }
  console.log("worker check: config present");
  console.log(describeAdapterBoundary());
  process.exit(0);
}

if (command === "start") {
  console.log("worker start: Step 04 no-op CLI. Full worker behavior is Step 06.");
  console.log(`adapter boundary: ${SIGNED_OFF_ADAPTER}`);
  process.exit(0);
}

console.error(`unknown worker command: ${command}`);
process.exit(1);
