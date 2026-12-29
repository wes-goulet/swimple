#!/usr/bin/env node

import { readFileSync, writeFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import readline from "readline";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = join(__dirname, "..");

// Get all files recursively, excluding .cursor folder
function getAllFiles(dir, fileList = []) {
  const files = readdirSync(dir);

  files.forEach((file) => {
    const filePath = join(dir, file);
    const stat = statSync(filePath);

    // Skip .cursor folder
    if (stat.isDirectory() && file === ".cursor") {
      return;
    }

    if (stat.isDirectory()) {
      getAllFiles(filePath, fileList);
    } else {
      fileList.push(filePath);
    }
  });

  return fileList;
}

/**
 * @param {string} version
 * @param {"major" | "minor" | "patch"} type
 */
function bumpVersion(version, type) {
  const [major, minor, patch] = version.split(".").map(Number);

  switch (type) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new Error(`Invalid bump type: ${type}`);
  }
}

function parseSemver(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  return version;
}

function printUsage() {
  console.error(
    "Usage: bump-version.mjs [patch|minor|major] | --set <x.y.z>\n" +
      "  With no arguments, prompts interactively for bump type."
  );
}

function parseArgs(argv) {
  if (argv.length === 0) {
    return { mode: "interactive" };
  }
  if (argv[0] === "--set" || argv[0] === "--to") {
    if (argv.length !== 2) {
      printUsage();
      process.exit(1);
    }
    return { mode: "set", version: parseSemver(argv[1].replace(/^v/i, "")) };
  }
  const type = argv[0].trim().toLowerCase();
  if (!["major", "minor", "patch"].includes(type)) {
    printUsage();
    process.exit(1);
  }
  return {
    mode: "bump",
    bumpType: /** @type {"major"|"minor"|"patch"} */ (type)
  };
}

// Ask user for bump type
function askBumpType(currentVersion) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  const majorVersion = bumpVersion(currentVersion, "major");
  const minorVersion = bumpVersion(currentVersion, "minor");
  const patchVersion = bumpVersion(currentVersion, "patch");

  return new Promise((resolve) => {
    rl.question(
      `Bump type (major (${majorVersion}), minor (${minorVersion}), patch (${patchVersion}) [default: patch]): `,
      (answer) => {
        rl.close();
        const trimmed = answer.trim().toLowerCase();
        // Default to patch if empty
        const type = trimmed || "patch";
        if (!["major", "minor", "patch"].includes(type)) {
          console.error(
            `Invalid bump type: ${type}. Must be major, minor, or patch.`
          );
          process.exit(1);
        }
        resolve(type);
      }
    );
  });
}

/**
 * @param {string} newVersion
 * @returns {number} count of files with swimple@ pins updated
 */
function updatePinnedSwimpleVersions(newVersion) {
  const files = getAllFiles(repoRoot);
  const versionPattern = /swimple@\d+\.\d+\.\d+/g;
  let filesUpdated = 0;

  files.forEach((filePath) => {
    try {
      const content = readFileSync(filePath, "utf-8");
      versionPattern.lastIndex = 0;
      if (versionPattern.test(content)) {
        versionPattern.lastIndex = 0;
        const updatedContent = content.replace(
          versionPattern,
          `swimple@${newVersion}`
        );
        writeFileSync(filePath, updatedContent, "utf-8");
        const relativePath = relative(repoRoot, filePath);
        console.log(`✓ Updated ${relativePath}`);
        filesUpdated++;
      }
    } catch (error) {
      if (error.code !== "EISDIR") {
        console.warn(
          `Warning: Could not process ${filePath}: ${error.message}`
        );
      }
    }
  });

  return filesUpdated;
}

/**
 * @param {string} newVersion
 */
function writePackageVersions(newVersion) {
  const packageJsonPath = join(repoRoot, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
  packageJson.version = newVersion;
  writeFileSync(
    packageJsonPath,
    JSON.stringify(packageJson, null, 2) + "\n",
    "utf-8"
  );
  console.log(`✓ Updated package.json`);

  const packageLockJsonPath = join(repoRoot, "package-lock.json");
  const packageLockJson = JSON.parse(
    readFileSync(packageLockJsonPath, "utf-8")
  );
  packageLockJson.version = newVersion;
  if (packageLockJson.packages && packageLockJson.packages[""]) {
    packageLockJson.packages[""].version = newVersion;
  }
  writeFileSync(
    packageLockJsonPath,
    JSON.stringify(packageLockJson, null, 2) + "\n",
    "utf-8"
  );
  console.log(`✓ Updated package-lock.json`);
}

// Main function
async function main() {
  const packageJsonPath = join(repoRoot, "package.json");
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
  const currentVersion = packageJson.version;

  console.log(`Current version: ${currentVersion}`);

  const args = parseArgs(process.argv.slice(2));
  let newVersion;

  if (args.mode === "interactive") {
    const bumpType = await askBumpType(currentVersion);
    newVersion = bumpVersion(currentVersion, bumpType);
  } else if (args.mode === "bump") {
    newVersion = bumpVersion(currentVersion, args.bumpType);
  } else {
    newVersion = args.version;
  }

  console.log(`New version: ${newVersion}`);

  if (newVersion === currentVersion) {
    console.log("Version unchanged; still updating pins if needed.");
  }

  writePackageVersions(newVersion);
  const filesUpdated = updatePinnedSwimpleVersions(newVersion);

  console.log(`\n✓ Version bump complete!`);
  console.log(`  Updated ${filesUpdated} file(s) with swimple@ pins`);
  console.log(`  Version: ${currentVersion} → ${newVersion}`);
}

main().catch((error) => {
  console.error("Error:", error.message);
  process.exit(1);
});
