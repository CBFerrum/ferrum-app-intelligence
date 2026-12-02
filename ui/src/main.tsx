// Intelligence's own interface at /intelligence/: ask in plain words, with every record in the records frame's lists
// and forms.

import { mountApp, setFrameMode } from "@ferrum/records/frame";
import { INTELLIGENCE_PACKAGES, routes } from "./routes";
import "./styles.css";

setFrameMode("app", INTELLIGENCE_PACKAGES);

mountApp({ route: "intelligence", routes });
