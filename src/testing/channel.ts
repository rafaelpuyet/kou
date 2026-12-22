// Test-only channel fake: delivery capture for assertions.
import type { Channel, Incoming, Outgoing } from "../gateway/channel.js";


export class TestChannel implements Channel {
  constructor(readonly name = "console") {}
  readonly sent: Outgoing[] = [];

  receive(_handler: (incoming: Incoming) => Promise<void>): void {
    // no-op
  }

  async send(out: Outgoing): Promise<void> {
    this.sent.push(out);
  }
}
