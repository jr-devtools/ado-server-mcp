import type { ToolDef } from "./common.js";
import { bulkTools } from "./bulk.js";
import { coreTools } from "./core.js";
import { pipelineTools } from "./pipelines.js";
import { repoTools } from "./repos.js";
import { reportTools } from "./reports.js";
import { searchTools } from "./search.js";
import { testplanTools } from "./testplan.js";
import { templateTools } from "./templates.js";
import { undoTools } from "./undo.js";
import { wikiTools } from "./wiki.js";
import { wiqlTools } from "./wiql.js";
import { witTools } from "./wit.js";
import { workTools } from "./work.js";

export const allTools: ToolDef<any>[] = [
  ...coreTools,
  ...witTools,
  ...bulkTools,
  ...wiqlTools,
  ...templateTools,
  ...undoTools,
  ...repoTools,
  ...pipelineTools,
  ...wikiTools,
  ...workTools,
  ...testplanTools,
  ...searchTools,
  ...reportTools,
];
