#!/usr/bin/env node

import { decodeSegmentToMono16k } from "./audio-utils.mjs";
import { fingerprintClip } from "../../landmark.js";

const [, , audioPath, startArg, endArg] = process.argv;

if (!audioPath || startArg === undefined || endArg === undefined) {
  console.error("Usage: node fingerprint-segment.mjs <audio> <startSec> <endSec>");
  process.exit(1);
}

const samples = await decodeSegmentToMono16k(audioPath, Number(startArg), Number(endArg));
const landmarks = fingerprintClip(samples);
process.stdout.write(JSON.stringify({ landmarks }));