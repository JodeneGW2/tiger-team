import { requireTestStage } from "../test-stage.ts";

requireTestStage(process.env.STAGE ?? "");
