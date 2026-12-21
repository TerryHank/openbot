import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { agentProviderDescriptor } from "@openbot/contracts/agent-providers";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { listFolderSkills } from "../src/main/skill-folder-discovery";

const root = await mkdtemp(join(tmpdir(), "openbot-skill-folder-"));
const output = resolve(".openbot-build/skill-folder-filter");
const folder = agentProviderDescriptor("pi").skillFolders[0];
assert.ok(folder);
const directory = join(root, folder);
const slug = "zzz-valid-skill";
const skill = join(directory, slug);
const agent = { provider: "pi", workspacePath: root } as const;

try {
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), `---\nname: ${slug}\ndescription: A valid workspace fixture.\n---\n`);
  for (let index = 0; index < 201; index++) {
    await writeFile(join(directory, `aaa-note-${String(index).padStart(3, "0")}.txt`), "Not a skill directory.");
  }
  const found = await runCauseEffect(listFolderSkills(agent, new Set()));
  assert.deepEqual(
    found.map((entry) => entry.slug),
    [slug],
  );
  assert.equal(found[0]?.description, "A valid workspace fixture.");
  assert.deepEqual(await runCauseEffect(listFolderSkills(agent, new Set([slug]))), []);
  await rm(skill, { recursive: true });
  assert.deepEqual(await runCauseEffect(listFolderSkills(agent, new Set())), []);
  await mkdir(output, { recursive: true });
  await writeFile(
    join(output, "report.json"),
    JSON.stringify(
      {
        passed: true,
        ordinaryFiles: 201,
        scenarios: ["candidate-limit", "description", "excluded-skill", "no-skills"],
      },
      null,
      2,
    ),
  );
  process.stdout.write("Skill folder discovery checks passed.\n");
} finally {
  await rm(root, { recursive: true, force: true });
}
