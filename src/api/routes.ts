import { invalid, missing, Problem } from "../errors.js";
import { choice, fields, id, integer } from "../input.js";
import { queueOptions, type Actor, type Workspace } from "../editing/workspace.js";
import type { Editions } from "../publication/editions.js";
import type { Recordings } from "../recording/service.js";

type Role = Actor["role"];
type Query = Record<string, string>;
interface Route {
  roles: readonly Role[];
  status?: number;
  mode?: "write" | "preview";
  jsonLines?: boolean;
  execute: (actor: Actor, body: unknown) => unknown;
}

const editors = ["editor"] as const;
const publishers = ["publisher"] as const;
const reviewers = ["reviewer", "adjudicator"] as const;
const itemReaders = ["editor", "reviewer", "adjudicator", "publisher"] as const;
const editionReaders = ["publisher", "reader"] as const;
const recordingReaders = ["editor", "reviewer", "adjudicator", "publisher"] as const;

function noQuery(query: Query): void {
  fields(query, []);
}

function numeric(input: string | undefined, label: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (input === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(input)) {
    invalid(`${label}须为整数`);
  }
  return integer(Number(input), label, min, max);
}

export class Routes {
  constructor(
    private readonly workspace: Workspace,
    private readonly editions: Editions,
    private readonly recordings: Recordings,
  ) {}

  match(method: string, path: string, query: Query): Route {
    const routes = this.at(path, query);
    const route = routes[method];
    if (!Object.hasOwn(routes, method) || !route) {
      throw new Problem(405, "method_not_allowed", "该路径不支持此 HTTP 方法", Object.keys(routes));
    }
    return route;
  }

  private at(path: string, query: Query): Record<string, Route> {
    switch (path) {
      case "/v1/taxonomies":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.taxonomies(queueOptions(query));
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (_, body) => {
            noQuery(query);
            return this.workspace.define(body);
          } },
        };
      case "/v1/questions":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.ingest(body, actor);
          } },
        };
      case "/v1/review-queue":
        return {
          GET: { roles: reviewers, execute: (actor) => this.workspace.queue(queueOptions(query), actor) },
        };
      case "/v1/variant-preview":
        return {
          POST: { roles: editors, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.workspace.variants(body);
          } },
        };
      case "/v1/release-plans":
        return {
          POST: { roles: publishers, mode: "preview", execute: (_, body) => {
            noQuery(query);
            return this.editions.preview(body);
          } },
        };
      case "/v1/releases":
        return {
          GET: { roles: editionReaders, execute: () => {
            const data = fields(query, [], ["after", "limit", "taxonomy", "consumer"]);
            return this.editions.list({
              after: data.after === undefined ? "" : id(data.after, "分页位置"),
              limit: data.limit === undefined ? 25 : integer(Number(data.limit), "每页数量", 1, 100),
              taxonomy: data.taxonomy === undefined ? undefined : id(data.taxonomy, "标注规范编号"),
              consumer: data.consumer === undefined ? undefined : id(data.consumer, "使用方编号"),
            });
          } },
          POST: { roles: publishers, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.editions.issue(body, actor.id);
          } },
        };
      case "/v1/consumers":
        return {
          POST: { roles: publishers, mode: "write", status: 201, execute: (_, body) => {
            noQuery(query);
            return this.editions.defineConsumer(body);
          } },
        };
      case "/v1/recordings":
        return {
          GET: { roles: recordingReaders, execute: () => {
            const data = fields(query, [], ["after", "limit", "project"]);
            return this.recordings.list({
              after: data.after === undefined ? "" : id(data.after, "分页位置"),
              limit: data.limit === undefined ? 25 : integer(Number(data.limit), "每页数量", 1, 100),
              project: data.project === undefined ? undefined : id(data.project, "所属项目"),
            });
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.recordings.create(body, actor.id);
          } },
        };
    }
    const parts = path.split("/");
    if (parts[1] === "v1" && parts[2] === "recordings") {
      return this.recording(parts.slice(3).map(decodeURIComponent), query);
    }
    const match = /^\/v1\/(taxonomies|questions|releases)\/([a-z][a-z0-9_-]{0,47})(?:\/([a-z-]+))?$/.exec(path);
    if (!match) {
      missing("接口");
    }
    const [, section, itemId, action] = match;
    if (section === "questions") {
      return this.question(id(itemId, "问句编号"), action, query);
    }
    if (section === "taxonomies" && !action) {
      return {
        GET: { roles: itemReaders, execute: () => {
          noQuery(query);
          return this.workspace.taxonomy(itemId!);
        } },
      };
    }
    if (section === "releases") {
      return this.release(id(itemId, "发行编号"), action, query);
    }
    missing("接口");
  }

  /**
   * /v1/recordings/{recording}
   * /v1/recordings/{recording}/transcriptions
   * /v1/recordings/{recording}/transcriptions/{transcription}
   * /v1/recordings/{recording}/transcriptions/{transcription}/versions
   * /v1/recordings/{recording}/transcriptions/{transcription}/versions/{n}/perspective
   * /v1/recordings/{recording}/candidates
   * /v1/recordings/{recording}/correspondences
   * /v1/recordings/{recording}/successions
   * /v1/recordings/{recording}/successions/{succession}
   */
  private recording(segments: string[], query: Query): Record<string, Route> {
    if (segments.length === 0) {
      missing("接口");
    }
    const [recordingId, section, item, sub, tail] = segments;
    if (segments.length > 6) {
      missing("接口");
    }
    const recording = id(recordingId, "录音编号");
    if (!section) {
      return {
        GET: { roles: recordingReaders, execute: () => {
          noQuery(query);
          return this.recordings.detail(recording);
        } },
      };
    }
    switch (section) {
      case "transcriptions":
        if (!item) {
          return {
            POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
              noQuery(query);
              return this.recordings.addTranscription(recording, body, actor.id);
            } },
          };
        }
        if (!sub) {
          return {
            GET: { roles: recordingReaders, execute: () => {
              noQuery(query);
              return this.recordings.transcriptionDetail(recording, id(item, "转写编号"));
            } },
          };
        }
        if (sub === "versions") {
          if (!tail) {
            return {
              POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
                noQuery(query);
                return this.recordings.reviseTranscription(recording, id(item, "转写编号"), body, actor.id);
              } },
            };
          }
          if (segments.length === 6 && segments[5] === "perspective") {
            return {
              POST: { roles: editors, mode: "preview", execute: (_, body) => {
                noQuery(query);
                return this.recordings.perspective(
                  recording, id(item, "转写编号"), integer(Number(tail), "转写版本", 1), body,
                );
              } },
            };
          }
        }
        missing("接口");
      case "candidates":
        if (segments.length !== 2) {
          missing("接口");
        }
        return {
          GET: { roles: recordingReaders, execute: () => {
            const data = fields(query, ["from", "fromVersion", "to", "toVersion"]);
            return this.recordings.candidates(recording, {
              from: id(data.from, "起始转写编号"),
              fromVersion: integer(Number(data.fromVersion), "起始转写版本", 1),
              to: id(data.to, "目标转写编号"),
              toVersion: integer(Number(data.toVersion), "目标转写版本", 1),
            });
          } },
        };
      case "correspondences":
        if (segments.length !== 2) {
          missing("接口");
        }
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.recordings.addCorrespondence(recording, body, actor.id);
          } },
        };
      case "successions":
        if (item && sub === "resolutions") {
          return {
            POST: { roles: editors, mode: "write", status: 201, execute: (_, body) => {
              noQuery(query);
              return this.recordings.resolveDispute(recording, id(item, "接续编号"), body);
            } },
          };
        }
        return item
          ? {
            GET: { roles: recordingReaders, execute: () => {
              noQuery(query);
              return this.recordings.succession(recording, id(item, "接续编号"));
            } },
          }
          : {
            GET: { roles: recordingReaders, execute: () => {
              noQuery(query);
              return { items: this.recordings.detail(recording).successions };
            } },
            POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
              noQuery(query);
              return this.recordings.addSuccession(recording, body, actor.id);
            } },
          };
      default:
        missing("接口");
    }
  }

  private question(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    switch (action) {
      case undefined:
        return {
          GET: { roles: itemReaders, execute: (actor) => {
            fields(query, [], ["revision"]);
            return this.workspace.detail(itemId, numeric(query.revision, "修订号", 1), actor);
          } },
        };
      case "revisions":
        return {
          GET: { roles: itemReaders, execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.history(itemId, numeric(query.after, "分页位置", 0) ?? 0, numeric(query.limit, "每页数量", 1, 100) ?? 25);
          } },
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.revise(itemId, body, actor);
          } },
        };
      case "issuances":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, [], ["after", "limit"]);
            return this.workspace.issuances(itemId, queueOptions(query));
          } },
        };
      case "comparison":
        return {
          GET: { roles: ["editor", "publisher"], execute: () => {
            fields(query, ["from", "to"]);
            const from = numeric(query.from, "起始修订号", 1)!;
            const to = numeric(query.to, "最终修订号", 1)!;
            if (from >= to) {
              invalid("最终修订号须晚于起始修订号");
            }
            return this.workspace.compare(itemId, from, to);
          } },
        };
      case "votes":
        return {
          POST: { roles: ["reviewer"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.vote(itemId, body, actor);
          } },
        };
      case "decision":
        return {
          POST: { roles: ["adjudicator"], mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.decide(itemId, body, actor);
          } },
        };
      case "withdrawal":
        return {
          POST: { roles: editors, mode: "write", status: 201, execute: (actor, body) => {
            noQuery(query);
            return this.workspace.withdraw(itemId, body, actor);
          } },
        };
      default:
        missing("接口");
    }
  }

  private release(itemId: string, action: string | undefined, query: Query): Record<string, Route> {
    if (!action) {
      return {
        GET: { roles: editionReaders, execute: () => {
          noQuery(query);
          return this.editions.detail(itemId);
        } },
      };
    }
    if (action === "rows") {
      return {
        GET: { roles: editionReaders, jsonLines: true, execute: () => {
          const data = fields(query, ["partition"], ["view"]);
          return this.editions.export(itemId, choice(data.partition, "分区", ["train", "holdout"]),
            data.view === undefined ? "" : id(data.view, "文字视角"));
        } },
      };
    }
    if (action === "coverage") {
      return {
        GET: { roles: editionReaders, execute: () => {
          noQuery(query);
          return this.editions.coverage(itemId);
        } },
      };
    }
    missing("接口");
  }
}
