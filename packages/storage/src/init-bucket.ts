import { createAttachmentStorage } from "./index";

try {
  await createAttachmentStorage().ensureBucket();
  console.log(JSON.stringify({ event: "storage.bucket_ready" }));
} catch {
  console.error(JSON.stringify({ event: "storage.bucket_initialization_failed" }));
  process.exitCode = 1;
}
