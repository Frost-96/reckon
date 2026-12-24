import { expectTypeOf, test } from "vitest";
import type {
  Arm,
  arms,
  FaultCondition,
  faultConditions,
  RunModelKind,
  runModelKinds,
} from "./experiment-api.ts";

test("the lists the results page sorts and filters by hold every value the task API sends, and no other", () => {
  expectTypeOf<(typeof arms)[number]>().toEqualTypeOf<Arm>();
  expectTypeOf<(typeof faultConditions)[number]>().toEqualTypeOf<FaultCondition>();
  expectTypeOf<(typeof runModelKinds)[number]>().toEqualTypeOf<RunModelKind>();
});
