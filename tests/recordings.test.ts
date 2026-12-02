import assert from "node:assert/strict";
import test from "node:test";
import { annotation, item, policy, session, taxonomy, type Edition } from "./support.js";

const project = taxonomy.id;

async function setupRecording(client: Awaited<ReturnType<typeof session>>) {
  await client.post("/v1/taxonomies", taxonomy);
  await client.post("/v1/recordings", {
    id: "tour-one",
    project,
    institution: "北馆采集室",
    reference: "audio/2026/0001",
    durationMs: 20000,
    note: "一号导览台录音",
  });
}

const baseSegments = [
  { id: "s1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
  { id: "s2", text: "只看陨石需要预约吗？", speaker: "visitor", startMs: 2000, endMs: 4000 },
  { id: "s3", text: "南门可以入场。", speaker: "guide", startMs: 4000, endMs: 6000 },
];

async function addBase(client: Awaited<ReturnType<typeof session>>) {
  return client.post<{ transcription: { latest: number } }>(
    "/v1/recordings/tour-one/transcriptions",
    { transcription: "duty", source: "值班员转写", note: "首份整段", confirmed: true, segments: baseSegments },
  );
}

test("同一录音接收多次整段或局部转写并保留来源、版本、可确认时间与说话人", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  const first = await addBase(client);
  assert.equal(first.transcription.latest, 1);
  const revision = await client.post<{ versions: unknown[] }>(
    "/v1/recordings/tour-one/transcriptions/duty/versions",
    {
      version: 1,
      source: "值班员补正",
      note: "补后半句",
      confirmed: true,
      basis: { transcription: "duty", version: 1 },
      scope: { kind: "partial", startMs: 2000, endMs: 4000 },
      segments: [{ id: "s2", text: "只看陨石需要提前预约吗？", speaker: "visitor", startMs: 2000, endMs: 4000 }],
    },
  );
  assert.equal(revision.versions.length, 2);
  const detail = await client.get<{
    transcriptions: { id: string; latest: number; versions: { number: number; basis: unknown; scope: { kind: string }; segments: { id: string }[] }[] }[];
  }>("/v1/recordings/tour-one");
  const duty = detail.transcriptions.find((entry) => entry.id === "duty");
  assert.equal(duty?.latest, 2);
  assert.deepEqual(duty?.versions[1]?.scope, { kind: "partial", start: 2000, end: 4000 });
  assert.deepEqual(duty?.versions[1]?.basis, { transcription: "duty", version: 1 });

  // First transcript must be whole-recording; a local span only comes as a correction.
  await client.reject("/v1/recordings/tour-one/transcriptions", {
    transcription: "second",
    source: "馆员乙",
    note: "只补一段",
    confirmed: true,
    scope: { kind: "partial", startMs: 2000, endMs: 4000 },
    segments: [{ id: "x1", text: "只看陨石", startMs: 2000, endMs: 2600 }],
  }, 409, "initial_scope");
});

test("区间相近只提名候选，缺说话人或词时间时保留多种可能，核实后才可承接", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "librarian",
    source: "馆员甲补录",
    note: "后半句改归下一位游客",
    confirmed: true,
    segments: [
      { id: "a1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "a2", text: "只看陨石需要预约吗？", speaker: "visitor", startMs: 2000, endMs: 3000 },
      { id: "a3", text: "需要提前预约。", speaker: "guide", startMs: 3000, endMs: 4000 },
    ],
  });
  const candidates = await client.get<{ items: { from: string; to: string; basis: string }[] }>(
    "/v1/recordings/tour-one/candidates?from=duty&fromVersion=1&to=librarian&toVersion=1",
  );
  assert.ok(candidates.items.some((entry) => entry.from === "s2" && entry.to === "a2"));
  assert.ok(candidates.items.every((entry) => entry.basis !== undefined));

  // Missing speaker/time keeps the correspondence open instead of forcing a pick.
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "partial",
    source: "馆员乙局部",
    note: "缺时间与说话人",
    confirmed: true,
    segments: [
      { id: "p1", text: "请问这块陨石有多重？", startMs: 0, endMs: 2000 },
      { id: "p2", text: "只看陨石需要预约吗？", startMs: 2000, endMs: 4000 },
      { id: "p3", text: "南门可以入场", startMs: 4000, endMs: 6000 },
    ],
  });
  const report = await client.post<{
    segments: { segment: string; status: string; alternatives: { basis: string; segments: string[] }[] }[];
    unresolved: string[];
  }>("/v1/recordings/tour-one/successions", {
    id: "duty-to-partial",
    base: { transcription: "duty", version: 1, segments: ["s1", "s2"] },
    branches: [
      { transcription: "librarian", version: 1 },
      { transcription: "partial", version: 1 },
    ],
  });
  assert.ok(report.unresolved.includes("s1"));
  const s1 = report.segments.find((entry) => entry.segment === "s1");
  assert.equal(s1?.status, "unresolved");
});

test("同一旧稿的两份有效补正可以办理接续，指出同时成立与互不相容的段落", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "first",
    source: "馆员甲",
    note: "校正展品词",
    confirmed: true,
    segments: [
      { id: "f1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "f2", text: "只看陨石需要预约吗？", speaker: "visitor", startMs: 2000, endMs: 4000 },
    ],
  });
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "second",
    source: "馆员乙",
    note: "后半句改归下一位游客",
    confirmed: true,
    segments: [
      { id: "g1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "g2", text: "只看陨石需要预约吗？", speaker: "visitor2", startMs: 2000, endMs: 4000 },
    ],
  });
  const report = await client.post<{
    simultaneous: { segment: string; branches: { branch: string; text: string }[] }[];
    incompatible: { segment: string; branches: { branch: string; text: string }[] }[];
    disputed: string[];
    usable: { branch: string; segments: string[]; text: string }[];
    id: string;
  }>("/v1/recordings/tour-one/successions", {
    id: "two-fixes",
    base: { transcription: "duty", version: 1, segments: ["s1", "s2"] },
    branches: [
      {
        transcription: "first",
        version: 1,
        mapping: [
          { base: "s1", segments: ["f1"] },
          { base: "s2", segments: ["f2"] },
        ],
      },
      {
        transcription: "second",
        version: 1,
        mapping: [
          { base: "s1", segments: ["g1"] },
          { base: "s2", segments: ["g2"] },
        ],
      },
    ],
  });
  assert.deepEqual(report.disputed, ["s2"]);
  assert.equal(report.simultaneous.length, 1);
  assert.equal(report.simultaneous[0]?.segment, "s1");
  assert.equal(report.incompatible[0]?.segment, "s2");
  // The matching part remains usable in both branches.
  assert.ok(report.usable.every((entry) => entry.segments.includes("f1") || entry.segments.includes("g1")));

  // Verifying only the disputed spot keeps the confirmed part usable.
  const narrowed = await client.post<{
    disputed: string[];
    usable: { branch: string; segments: string[] }[];
    segments: { segment: string; status: string; resolution: { branch: string } | null }[];
  }>("/v1/recordings/tour-one/successions/two-fixes/resolutions", {
    segment: "s2",
    branch: "second",
    segments: ["g2"],
    note: "核实后半句属于下一位游客",
  });
  assert.deepEqual(narrowed.disputed, []);
  const s2 = narrowed.segments.find((entry) => entry.segment === "s2");
  assert.equal(s2?.status, "resolved");
  assert.equal(s2?.resolution?.branch, "second");
  const firstBranch = narrowed.usable.find((entry) => entry.branch === "first");
  assert.deepEqual(firstBranch?.segments, ["f1"]);
});

test("重叠分歧会影响两种文字视角时，各自查到需要补的依据", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "first",
    source: "馆员甲",
    note: "校正展品词",
    confirmed: true,
    segments: [
      { id: "f1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "f2", text: "只看陨石需要预约吗？", speaker: "visitor", startMs: 2000, endMs: 4000 },
    ],
  });
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "second",
    source: "馆员乙",
    note: "后半句改归下一位游客",
    confirmed: true,
    segments: [
      { id: "g1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "g2", text: "只看陨石需要预约吗？", speaker: "visitor2", startMs: 2000, endMs: 4000 },
    ],
  });
  await client.post("/v1/recordings/tour-one/successions", {
    id: "both-fixes",
    base: { transcription: "duty", version: 1, segments: ["s1", "s2"] },
    branches: [
      { transcription: "first", version: 1, mapping: [{ base: "s1", segments: ["f1"] }, { base: "s2", segments: ["f2"] }] },
      { transcription: "second", version: 1, mapping: [{ base: "s1", segments: ["g1"] }, { base: "s2", segments: ["g2"] }] },
    ],
  });
  const turns = await client.post<{ eligible: boolean; basisNeeded: string[] }>(
    "/v1/recordings/tour-one/transcriptions/duty/versions/1/perspective",
    { segments: ["s1", "s2"], perspective: "turns", succession: "both-fixes" }, "editor", 200,
  );
  assert.equal(turns.eligible, false);
  assert.ok(turns.basisNeeded.some((line) => line.includes("s2")));
});

test("来源可以绑定问句修订；不同说话人的片段不能证明同一个完整问题", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "corrected",
    source: "馆员甲",
    note: "更正后半句说话人",
    confirmed: true,
    segments: [
      { id: "c1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "c2", text: "只看陨石需要预约吗？", speaker: "guide", startMs: 2000, endMs: 4000 },
    ],
  });
  await client.post("/v1/questions", {
    ...item("meteor", "请问这块陨石有多重，需要预约吗"),
    source: {
      recording: "tour-one",
      transcription: "duty",
      version: 1,
      segments: ["s1", "s2"],
      perspective: "verified",
    },
  });
  // A verified "one complete question" view cannot span two speakers.
  await client.reject("/v1/questions", {
    ...item("meteor-two", "请问这块陨石有多重，需要预约吗"),
    source: {
      recording: "tour-one",
      transcription: "corrected",
      version: 1,
      segments: ["c1", "c2"],
      perspective: "verified",
    },
  }, 409, "source_not_one_question");
  const raw = "请问这块陨石有多重，需要预约吗";
  await client.vote("meteor", 1, annotation("measure", raw, "有多重"), "first");
  await client.vote("meteor", 2, annotation("measure", raw, "有多重"), "second");
  // Rewording changes the normalized text, so a carry is refused.
  await client.reject("/v1/questions/meteor/revisions", {
    version: 3,
    taxonomy: project,
    text: "请问这块陨石大概有多重，要不要预约",
    note: "换到更正稿",
    policy: "carry",
    source: {
      recording: "tour-one",
      transcription: "corrected",
      version: 1,
      segments: ["c1", "c2"],
      perspective: "turns",
    },
  }, 409, "text_changed");
});

test("按使用方核定新版可领数据与覆盖，可疑对应足以连到旧训练则不计独立", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "reworded",
    source: "馆员乙",
    note: "另一个转写分支，换了问句编号",
    confirmed: true,
    segments: [
      { id: "r1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
    ],
  });
  const rawA = "请问这块陨石有多重";
  await client.post("/v1/questions", {
    ...item("mass-a", rawA),
    source: { recording: "tour-one", transcription: "duty", version: 1, segments: ["s1"], perspective: "verified" },
  });
  await client.vote("mass-a", 1, annotation("measure", rawA, "有多重"), "first");
  await client.vote("mass-a", 2, annotation("measure", rawA, "有多重"), "second");
  const rawB = "陨石标本的重量是多少克";
  await client.post("/v1/questions", {
    ...item("mass-b", rawB, "mass-b"),
    source: { recording: "tour-one", transcription: "reworded", version: 1, segments: ["r1"], perspective: "verified" },
  });
  await client.vote("mass-b", 1, annotation("measure", rawB, "多少克"), "first");
  await client.vote("mass-b", 2, annotation("measure", rawB, "多少克"), "second");
  const entry = "到展厅之前还要预约吗";
  await client.agree("unrelated", "admission", entry, "预约");
  const separate = "南门能买入馆票吗";
  await client.agree("entry-two", "admission", separate, "买入馆票");
  // Unverified correspondence links the two branches: a doubtful link still counts.
  await client.post("/v1/recordings/tour-one/correspondences", {
    id: "link-branches",
    relation: "same",
    from: { transcription: "duty", version: 1, segments: ["s1"] },
    to: { transcription: "reworded", version: 1, segments: ["r1"] },
    note: "尚待核实",
    verified: false,
  });
  await client.post("/v1/consumers", { id: "trainer", name: "训练使用方" }, "publisher");
  const first = await client.preview({ ...policy, consumer: "trainer" });
  assert.equal(first.ready, true);
  assert.deepEqual(first.manifest.independence?.priorReleases, []);
  const edition = await client.post<Edition>("/v1/releases", {
    id: "edition-one",
    policy: { ...policy, consumer: "trainer" },
    fingerprint: first.fingerprint,
    consumer: "trainer",
  }, "publisher");
  assert.equal(edition.consumer?.id, "trainer");

  // A later preview for the same consumer sees the same recording as dependent.
  const second = await client.preview({ ...policy, consumer: "trainer" });
  assert.equal(second.ready, true);
  const independence = second.manifest.independence;
  assert.deepEqual(independence?.priorReleases, ["edition-one"]);
  assert.ok(independence?.dependent.some((entry) => entry.itemId === "mass-a"));
  assert.ok(independence?.dependent.some((entry) => entry.itemId === "mass-b"));
  // But a genuinely separate question is still independent.
  assert.ok(!independence?.dependent.some((entry) => entry.itemId === "unrelated"));
});

test("重叠区域的分歧给出各文字视角所需补的依据", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  const turns = await client.post<{ eligible: boolean; basisNeeded: string[]; omitted: string[]; turns: unknown[] }>(
    "/v1/recordings/tour-one/transcriptions/duty/versions/1/perspective",
    { segments: ["s1", "s2", "s3"], perspective: "turns" }, "editor", 200,
  );
  assert.equal(turns.eligible, true);
  assert.equal(turns.omitted.length, 0);
  assert.equal(turns.turns.length, 2);
  const verified = await client.post<{ eligible: boolean; basisNeeded: string[] }>(
    "/v1/recordings/tour-one/transcriptions/duty/versions/1/perspective",
    { segments: ["s1", "s2", "s3"], perspective: "verified" }, "editor", 200,
  );
  assert.equal(verified.eligible, false);
  assert.ok(verified.basisNeeded.length > 0);
});

const carryText = "请问这块陨石有多重，需要预约吗";
const carryTextReformatted = "请问这块陨石有多重, 需要预约吗";

async function prepareQualifier(client: Awaited<ReturnType<typeof session>>, speaker: string) {
  await setupRecording(client);
  await addBase(client);
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "corrected",
    source: "馆员甲",
    note: "更正说话人",
    confirmed: true,
    segments: [
      { id: "c1", text: "请问这块陨石有多重？", speaker, startMs: 0, endMs: 2000 },
      { id: "c2", text: "只看陨石需要预约吗？", speaker, startMs: 2000, endMs: 4000 },
    ],
  });
  await client.post("/v1/questions", {
    ...item("qualifier", carryText),
    source: { recording: "tour-one", transcription: "duty", version: 1, segments: ["s1", "s2"], perspective: "verified" },
  });
  const label = {
    outcome: "include" as const,
    intent: "measure",
    spans: [
      { kind: "requested" as const, start: carryText.indexOf("有多重"), end: carryText.indexOf("有多重") + 3, quote: "有多重" },
      { kind: "qualifier" as const, start: carryText.indexOf("需要预约"), end: carryText.indexOf("需要预约") + 4, quote: "需要预约" },
    ],
  };
  await client.vote("qualifier", 1, label, "first");
  await client.vote("qualifier", 2, label, "second");
  return label;
}

test("限定沿用须证明仍在同一问意；说话人更正推翻限定即使字词仍可对齐", async (t) => {
  const client = await session();
  t.after(client.dispose);
  const label = await prepareQualifier(client, "guide");
  // Same words and punctuation normalization, but the speaker was corrected, so
  // the qualifier no longer belongs to the same question intent.
  await client.reject("/v1/questions/qualifier/revisions", {
    version: 3,
    taxonomy: project,
    text: carryTextReformatted,
    note: "沿用旧决定",
    policy: "carry",
    source: { recording: "tour-one", transcription: "corrected", version: 1, segments: ["c1", "c2"], perspective: "verified" },
  }, 409, "speaker_corrected");
  assert.equal((await client.detail("qualifier")).question.latest, 1);

  // Control: same speaker correction target keeps the qualifier relation.
  const client2 = await session();
  t.after(client2.dispose);
  await prepareQualifierFor(client2, "visitor");
  const carried = await client2.post<{ decision: { method: string; annotation: typeof label } }>(
    "/v1/questions/qualifier/revisions",
    {
      version: 3,
      taxonomy: project,
      text: carryTextReformatted,
      note: "沿用旧决定",
      policy: "carry",
      source: { recording: "tour-one", transcription: "corrected", version: 1, segments: ["c1", "c2"], perspective: "verified" },
    },
  );
  assert.equal(carried.decision.method, "carry");
  assert.deepEqual(carried.decision.annotation.spans.map((span) => span.kind), ["requested", "qualifier"]);
});

async function prepareQualifierFor(client: Awaited<ReturnType<typeof session>>, speaker: string) {
  await prepareQualifier(client, speaker);
}

test("限定跨到新稿的两段，只有证明仍属同一问意时才可沿用", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  // The corrected draft splits the qualifier-facing speech into two segments,
  // both still spoken by the visitor.
  await client.post("/v1/recordings/tour-one/transcriptions", {
    transcription: "split",
    source: "馆员甲",
    note: "后半句拆成两段",
    confirmed: true,
    segments: [
      { id: "x1", text: "请问这块陨石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "x2", text: "只看陨石", speaker: "visitor", startMs: 2000, endMs: 2600 },
      { id: "x3", text: "需要预约吗？", speaker: "visitor", startMs: 2600, endMs: 4000 },
    ],
  });
  await client.post("/v1/questions", {
    ...item("split-qualifier", carryText),
    source: { recording: "tour-one", transcription: "duty", version: 1, segments: ["s1", "s2"], perspective: "verified" },
  });
  const label = {
    outcome: "include" as const,
    intent: "measure",
    spans: [
      { kind: "requested" as const, start: carryText.indexOf("有多重"), end: carryText.indexOf("有多重") + 3, quote: "有多重" },
      { kind: "qualifier" as const, start: carryText.indexOf("需要预约"), end: carryText.indexOf("需要预约") + 4, quote: "需要预约" },
    ],
  };
  await client.vote("split-qualifier", 1, label, "first");
  await client.vote("split-qualifier", 2, label, "second");
  const carried = await client.post<{ decision: { method: string } }>(
    "/v1/questions/split-qualifier/revisions",
    {
      version: 3,
      taxonomy: project,
      text: carryTextReformatted,
      note: "沿用限定",
      policy: "carry",
      source: { recording: "tour-one", transcription: "split", version: 1, segments: ["x1", "x2", "x3"], perspective: "verified" },
    },
  );
  assert.equal(carried.decision.method, "carry");
});

test("旧决定跨对象、求证与限定时，编辑能看出哪些局部证据在原处、哪些须独立审阅", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await prepareQualifier(client, "visitor");
  await client.post("/v1/questions/qualifier/revisions", {
    version: 3,
    taxonomy: project,
    text: "请问这块样品有多重, 需要预约吗",
    note: "把陨石改成样品",
    policy: "fresh",
    source: { recording: "tour-one", transcription: "corrected", version: 1, segments: ["c1", "c2"], perspective: "verified" },
  });
  const diff = await client.get<{
    previousEvidence: { source: { kind: string; quote: string }; disposition: string; intactAt: unknown }[];
  }>("/v1/questions/qualifier/comparison?from=1&to=2");
  const byKind = new Map(diff.previousEvidence.map((entry) => [entry.source.kind, entry]));
  // The object change envelope covers the requested span, so it must be re-reviewed,
  // while the untouched qualifier stays where it was.
  assert.equal(byKind.get("requested")?.disposition, "needs_review");
  assert.equal(byKind.get("qualifier")?.disposition, "still_in_place");
});

test("两种文字视角各有取舍时分别导出，未单列的片段不当作从未出现", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  const raw = "请问这块陨石有多重";
  await client.post("/v1/questions", {
    ...item("turns-view", raw),
    source: { recording: "tour-one", transcription: "duty", version: 1, segments: ["s1", "s2"], perspective: "turns" },
  });
  await client.vote("turns-view", 1, annotation("measure", raw, "有多重"), "first");
  await client.vote("turns-view", 2, annotation("measure", raw, "有多重"), "second");
  const otherMeasure = "展厅入口的矿石标价多少元";
  await client.agree("price", "measure", otherMeasure, "多少元");
  const admission = "到展厅之前还要预约吗";
  await client.agree("entry", "admission", admission, "预约");
  const entryTwo = "南门能买入馆票吗";
  await client.agree("entry-two", "admission", entryTwo, "买入馆票");
  const plan = await client.preview();
  assert.equal(plan.ready, true);
  const edition = await client.post<Edition>("/v1/releases", { id: "views", policy, fingerprint: plan.fingerprint }, "publisher");
  const partition = edition.manifest.groups.find((group) => group.members.includes("turns-view"))?.partition;
  assert.ok(partition);
  assert.deepEqual(edition.views, ["", "turns"]);
  const found = (await Promise.all([
    client.viewRows("views", "train", "turns"),
    client.viewRows("views", "holdout", "turns"),
  ])).flatMap((file) => file.rows).find((row) => row.itemId === "turns-view");
  assert.equal(found?.view, "turns");
  const all = (await Promise.all([
    client.rows("views", "train"),
    client.rows("views", "holdout"),
  ])).flatMap((file) => file.rows).find((row) => row.itemId === "turns-view");
  assert.equal(all?.view, "turns");
  assert.deepEqual((await client.get<{ counts: { train: number } }>("/v1/releases/views/coverage", "publisher")).counts.train,
    edition.manifest.counts.train);
  const check = await client.post<{ omitted: string[]; sourceSegments: number }>(
    "/v1/recordings/tour-one/transcriptions/duty/versions/1/perspective",
    { segments: ["s1"], perspective: "turns" }, "editor", 200,
  );
  // s2 and s3 are not broken out by this view, but they still exist upstream.
  assert.deepEqual(check.omitted, ["s2", "s3"]);
  assert.equal(check.sourceSegments, 3);
});

test("已交出的发行保留当时原文，之后的转写更正不改变领取事实", async (t) => {
  const client = await session();
  t.after(client.dispose);
  await setupRecording(client);
  await addBase(client);
  const raw = "请问这块陨石有多重";
  await client.post("/v1/questions", {
    ...item("frozen", raw),
    source: { recording: "tour-one", transcription: "duty", version: 1, segments: ["s1"], perspective: "verified" },
  });
  await client.vote("frozen", 1, annotation("measure", raw, "有多重"), "first");
  await client.vote("frozen", 2, annotation("measure", raw, "有多重"), "second");
  const otherMeasure = "展厅入口的矿石标价多少元";
  await client.agree("price", "measure", otherMeasure, "多少元");
  const admission = "到展厅之前还要预约吗";
  await client.agree("entry", "admission", admission, "预约");
  const entryTwo = "南门能买入馆票吗";
  await client.agree("entry-two", "admission", entryTwo, "买入馆票");
  const plan = await client.preview();
  const edition = await client.post<Edition>("/v1/releases", { id: "frozen-edition", policy, fingerprint: plan.fingerprint }, "publisher");
  const partition = edition.manifest.groups.find((group) => group.members.includes("frozen"))?.partition;
  assert.ok(partition);
  const before = await client.rows("frozen-edition", partition);
  // Correct the transcription after the fact.
  await client.post("/v1/recordings/tour-one/transcriptions/duty/versions", {
    version: 1,
    source: "值班员复核",
    note: "陨石更正为矿石",
    confirmed: true,
    basis: { transcription: "duty", version: 1 },
    segments: [
      { id: "s1", text: "请问这块矿石有多重？", speaker: "visitor", startMs: 0, endMs: 2000 },
      { id: "s2", text: "只看陨石需要预约吗？", speaker: "visitor", startMs: 2000, endMs: 4000 },
      { id: "s3", text: "南门可以入场。", speaker: "guide", startMs: 4000, endMs: 6000 },
    ],
  });
  const after = await client.rows("frozen-edition", partition);
  assert.equal(after.text, before.text);
  assert.equal(after.rows.find((row) => row.itemId === "frozen")?.text, raw);
});
