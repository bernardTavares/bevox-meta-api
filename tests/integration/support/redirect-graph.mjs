/**
 * Loaded with `--import` in a gateway started by a test: whatever the process
 * asks of the Graph API goes to the stand-in, what it delivers to
 * https://consumer.test goes to the test's consumer, and any other address
 * outside this machine is refused. The gateway's own code and limits are untouched.
 */
import { Agent, setGlobalDispatcher } from "undici";

const standIn = process.env.TEST_STAND_IN_META;
if (!standIn) throw new Error("TEST_STAND_IN_META is not set");

class ToTheStandIn extends Agent {
  dispatch(options, handler) {
    const { hostname } = new URL(String(options.origin));
    if (hostname === "graph.facebook.com") {
      return super.dispatch({ ...options, origin: standIn }, handler);
    }
    if (hostname === "consumer.test") {
      return super.dispatch({ ...options, origin: process.env.TEST_CONSUMER }, handler);
    }
    if (hostname !== "127.0.0.1" && hostname !== "localhost") {
      throw new Error("a test tried to leave this machine");
    }
    return super.dispatch(options, handler);
  }
}

setGlobalDispatcher(new ToTheStandIn());
