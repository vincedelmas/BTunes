import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";


const hashBufferSize = 1024 * 1024;


export async function fileHash(path: string) {
    const hash = createHash("sha256");

    for await (const chunk of createReadStream(path, { highWaterMark: hashBufferSize })) {
        hash.update(chunk);
    }

    return hash.digest("hex");
}
