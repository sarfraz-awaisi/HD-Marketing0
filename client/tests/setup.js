import * as matchers from "@testing-library/jest-dom/matchers";
import { expect, afterEach } from "vitest";
import { cleanup, configure } from "@testing-library/react";
expect.extend(matchers);
// How long findBy... and waitFor wait. The first page a file opens can take
// more than the usual second while other files run on the same processors.
configure({ asyncUtilTimeout: 8000 });
afterEach(cleanup);
