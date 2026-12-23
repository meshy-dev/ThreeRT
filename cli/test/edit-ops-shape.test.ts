// Operations that change an object's shape. The other half is in edit-ops-look.test.ts, so that they run side by side.
import { everywhere } from "./edit-samples.ts";
everywhere(["flatten", "scale", "taper", "roughen", "smooth", "round", "push", "lean", "twist"]);
