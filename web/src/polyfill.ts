// @plinth-protocol/launch uses Buffer; browsers do not have it. Must be imported first.
import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
