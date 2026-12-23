#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const defaultManifest = path.resolve(scriptDirectory, "..", "release-manifest.json");

function usage() {
  console.log(
    "Usage: node contracts/scripts/verify-release-manifest.mjs " +
      "--chain <evm|soroban|starknet> --network <name> --contract <name> " +
      "--deployed-address <address> [--manifest <path>]",
  );
}

function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--help" || option === "-h") {
      return { help: true };
    }
    if (!option.startsWith("--") || !args[index + 1]) {
      throw new Error(`Missing value for option: ${option}`);
    }
    const key = option.slice(2);
    if (!["chain", "network", "contract", "deployed-address", "manifest"].includes(key)) {
      throw new Error(`Unknown option: ${option}`);
    }
    options[key] = args[index + 1];
    index += 1;
  }
  return options;
}

function normalizeAddress(chain, address) {
  const value = String(address).trim();
  return chain === "evm" || chain === "starknet" ? value.toLowerCase() : value;
}

async function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) {
      usage();
      return;
    }

    for (const required of ["chain", "network", "contract", "deployed-address"]) {
      if (!options[required]?.trim()) {
        throw new Error(`Required option is missing: --${required}`);
      }
    }

    const manifestPath = options.manifest
      ? path.resolve(process.cwd(), options.manifest)
      : defaultManifest;
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.deployments)) {
      throw new Error("Manifest must have schemaVersion 1 and a deployments array");
    }

    const matches = manifest.deployments.filter(
      (entry) =>
        String(entry.chain).toLowerCase() === options.chain.toLowerCase() &&
        String(entry.network).toLowerCase() === options.network.toLowerCase() &&
        String(entry.contract).toLowerCase() === options.contract.toLowerCase(),
    );
    if (matches.length !== 1) {
      throw new Error(
        matches.length === 0
          ? `No manifest address found for ${options.chain}/${options.network}/${options.contract}`
          : `Manifest has duplicate entries for ${options.chain}/${options.network}/${options.contract}`,
      );
    }

    const expected = normalizeAddress(options.chain.toLowerCase(), matches[0].address);
    const actual = normalizeAddress(options.chain.toLowerCase(), options["deployed-address"]);
    if (!expected || expected !== actual) {
      throw new Error(
        `Address mismatch for ${options.chain}/${options.network}/${options.contract}: ` +
          `manifest=${matches[0].address ?? "(missing)"}, deployed=${options["deployed-address"]}`,
      );
    }

    console.log(
      `Verified ${options.chain}/${options.network}/${options.contract}: ${matches[0].address}`,
    );
  } catch (error) {
    console.error(`Release manifest verification failed: ${error.message}`);
    process.exitCode = 1;
  }
}

main();
