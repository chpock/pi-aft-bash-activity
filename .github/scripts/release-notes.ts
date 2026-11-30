import { readFileSync } from "node:fs";
import { releaseVersion } from "./set-release-version.ts";

export function releaseNotes(changelog: string, tag: string | undefined): string {
  const version = releaseVersion(tag);
  const heading = `## [${version}]`;
  const sections = changelog.replaceAll("\r\n", "\n").split(/\n(?=## )/);
  const matches = sections.filter((section) => section.split("\n", 1)[0].trimEnd() === heading);
  if (matches.length === 0) throw new Error(`Missing CHANGELOG.md section ${heading}.`);
  if (matches.length > 1) throw new Error(`Duplicate CHANGELOG.md section ${heading}.`);

  const body = matches[0].split("\n").slice(1);
  const first = body.findIndex((line) => line.trim());
  if (first === -1) throw new Error(`Empty CHANGELOG.md section ${heading}.`);
  const last = body.findLastIndex((line) => line.trim());
  return body.slice(first, last + 1).join("\n");
}

if (import.meta.main) {
  process.stdout.write(`${releaseNotes(readFileSync("CHANGELOG.md", "utf8"), process.env.RELEASE_TAG)}\n`);
}
