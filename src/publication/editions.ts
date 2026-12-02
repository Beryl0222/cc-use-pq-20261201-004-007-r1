import { conflict, invalid, missing } from "../errors.js";
import { fields, id } from "../input.js";
import type { Corpus } from "../storage/corpus.js";
import type { Workspace } from "../editing/workspace.js";
import { analyzeIndependence } from "../recording/independence.js";
import { readConsumer } from "../recording/model.js";
import { checkPlan, createPlan, MAX_CANDIDATES, readIssue } from "./plan.js";
import { packPartition } from "./payload.js";
import { readPolicy, type Partition, type SplitPolicy } from "./split.js";

export class Editions {
  constructor(
    private readonly corpus: Corpus,
    private readonly workspace: Workspace,
    private readonly clock: () => string,
  ) {}

  private compile(policy: SplitPolicy, consumer?: string) {
    const taxonomy = this.workspace.taxonomy(policy.taxonomy);
    const candidates = this.corpus.candidates(policy.taxonomy, MAX_CANDIDATES + 1);
    const independence = consumer
      ? analyzeIndependence(
        this.corpus,
        consumer,
        candidates.map((candidate) => ({ itemId: candidate.question.id, source: candidate.revision.source })),
      )
      : undefined;
    return createPlan(taxonomy, policy, candidates, { consumer, independence });
  }

  preview(value: unknown) {
    const data = fields(value, ["taxonomy", "holdoutPercent", "minPerIntent", "seed"], ["consumer"]);
    const policy = readPolicy(data);
    const consumer = data.consumer === undefined ? undefined : id(data.consumer, "使用方编号");
    if (consumer) {
      this.consumer(consumer);
    }
    const { fingerprint, manifest, blocks } = this.compile(policy, consumer);
    return { fingerprint, manifest, blocks, ready: blocks.length === 0 };
  }

  defineConsumer(value: unknown) {
    const consumer = readConsumer(value);
    if (this.corpus.consumer(consumer.id)) {
      conflict("consumer_exists", "使用方编号已存在");
    }
    this.corpus.addConsumer(consumer.id, consumer.name);
    return consumer;
  }

  issue(value: unknown, actor: string) {
    const command = readIssue(value);
    if (this.corpus.release(command.id)) {
      conflict("release_exists", "发行编号已存在");
    }
    if (command.consumer) {
      this.consumer(command.consumer);
    }
    const plan = this.compile(command.policy, command.consumer);
    checkPlan(plan, command.fingerprint);
    this.corpus.addRelease(command.id, actor, this.clock(), plan, command.consumer ?? null);
    return this.detail(command.id);
  }

  private consumer(id: string) {
    const consumer = this.corpus.consumer(id);
    if (!consumer) {
      missing("使用方");
    }
    return consumer;
  }

  detail(id: string) {
    const release = this.corpus.release(id) ?? missing("发行");
    const consumer = release.consumer ?? null;
    return {
      ...release,
      consumer: consumer ? this.corpus.consumer(consumer) ?? consumer : null,
      views: Object.keys(release.manifest.views ?? {}).sort(),
      downloadable: release.withdrawnMembers === 0,
    };
  }

  coverage(id: string) {
    const release = this.detail(id);
    return {
      id: release.id,
      taxonomy: release.taxonomy,
      consumer: release.consumer,
      downloadable: release.downloadable,
      counts: release.manifest.counts,
      coverage: release.manifest.coverage,
      views: release.views,
      exports: release.manifest.exports,
      groups: release.manifest.groups.map((group) => ({
        id: group.id,
        partition: group.partition,
        members: group.members,
        duplicates: group.duplicates,
        uses: group.uses,
      })),
      provenance: release.manifest.provenance,
    };
  }

  list(options: { after: string; limit: number; taxonomy?: string; consumer?: string }) {
    if (options.taxonomy) {
      this.workspace.taxonomy(options.taxonomy);
    }
    const rows = this.corpus.releases(options.after, options.limit + 1, options.taxonomy, options.consumer);
    const items = rows.slice(0, options.limit).map((row) => ({
      ...row,
      consumer: row.consumer ? this.corpus.consumer(row.consumer) ?? row.consumer : null,
      downloadable: row.withdrawnMembers === 0,
    }));
    return { items, next: rows.length > options.limit ? items.at(-1)!.id : null };
  }

  export(id: string, partition: Partition, view = ""): string {
    const release = this.detail(id);
    if (!release.downloadable) {
      conflict("release_withheld", "该发行含已撤回语料，请查阅发行清单并重新发行");
    }
    const views = release.manifest.views ?? {};
    if (view !== "" && !Object.hasOwn(views, view)) {
      invalid("该发行没有此文字视角", { views: Object.keys(views) });
    }
    return packPartition(this.corpus.releaseRows(id, partition, view), release.manifest, partition, view);
  }
}
