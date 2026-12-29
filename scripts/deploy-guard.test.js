// Contract tests for the Studio deploy guard. Pure Node (node:test), no network, no Graph CLI:
// `run` takes the environment and a config reader, so the checks are exercised without touching
// config/*.json on disk except where the real files are the thing under test.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describe, it } = require("node:test");

const guard = require("./deploy-guard");

const VALID_ADDRESS = "0x4a0C7e5807f9174499a8F56F2C69c61b39a4c64D";
// The first example address of EIP-55, so the agent and the escrow differ as they do on a chain.
const OTHER_VALID_ADDRESS = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const resolvedConfig = {
  network: "base",
  EVMAIAgent: { address: VALID_ADDRESS, startBlock: 36720090 },
  EVMAIAgentEscrow: { address: OTHER_VALID_ADDRESS, startBlock: 36720090 },
};
// The shape a config has before its network's contracts exist.
const placeholderConfig = {
  network: "base",
  EVMAIAgent: { address: "0xYOUR_MAINNET_PROXY_ADDRESS", startBlock: 12345678 },
  EVMAIAgentEscrow: {
    address: "0xYOUR_MAINNET_ESCROW_PROXY_ADDRESS",
    startBlock: 12345678,
  },
};
const readCommitted = (name) =>
  JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "config", name), "utf8"),
  );

describe("checkVersionLabel", () => {
  it("accepts a vX.Y.Z label", () => {
    assert.equal(guard.checkVersionLabel({ SUBGRAPH_VERSION: "v0.4.0" }), null);
  });

  it("accepts a pre-release suffix", () => {
    assert.equal(
      guard.checkVersionLabel({ SUBGRAPH_VERSION: "v0.4.0-rc.1" }),
      null,
    );
  });

  it("rejects unset, empty and non-semver labels, naming the variable", () => {
    for (const env of [
      {},
      { SUBGRAPH_VERSION: "" },
      { SUBGRAPH_VERSION: "0.4.0" },
      { SUBGRAPH_VERSION: "latest" },
    ]) {
      const problem = guard.checkVersionLabel(env);
      assert.ok(problem, `expected a problem for ${JSON.stringify(env)}`);
      assert.match(problem, /SUBGRAPH_VERSION/);
    }
  });
});

describe("findPlaceholders", () => {
  it("returns nothing for a resolved config", () => {
    assert.deepEqual(guard.findPlaceholders(resolvedConfig), []);
  });

  it("finds no placeholder in the committed mainnet and testnet configs", () => {
    for (const name of ["base-mainnet.json", "base-testnet.json"]) {
      assert.deepEqual(guard.findPlaceholders(readCommitted(name)), [], name);
    }
  });

  it("names each committed config's own network", () => {
    assert.equal(readCommitted("base-mainnet.json").network, "base");
    assert.equal(readCommitted("base-testnet.json").network, "base-sepolia");
  });

  it("gives the agent and the escrow different addresses in the committed mainnet config", () => {
    const config = readCommitted("base-mainnet.json");
    assert.notEqual(
      config.EVMAIAgent.address.toLowerCase(),
      config.EVMAIAgentEscrow.address.toLowerCase(),
    );
  });

  it("flags placeholder addresses and start blocks", () => {
    const problems = guard.findPlaceholders(placeholderConfig);
    assert.ok(problems.some((p) => p.includes("EVMAIAgent.address")));
    assert.ok(problems.some((p) => p.includes("EVMAIAgentEscrow.address")));
    assert.ok(problems.some((p) => p.includes("EVMAIAgent.startBlock")));
    assert.ok(problems.some((p) => p.includes("EVMAIAgentEscrow.startBlock")));
    assert.equal(problems.length, 4);
  });

  it("flags a well-formed address next to a placeholder start block", () => {
    const problems = guard.findPlaceholders({
      ...resolvedConfig,
      EVMAIAgentEscrow: { address: OTHER_VALID_ADDRESS, startBlock: 12345678 },
    });
    assert.deepEqual(problems.length, 1);
    assert.match(problems[0], /EVMAIAgentEscrow\.startBlock/);
  });

  it("flags an address whose letter case is not its checksum, so a mistyped character does not pass", () => {
    // VALID_ADDRESS with its last character changed from D to d.
    const mistyped = `${VALID_ADDRESS.slice(0, -1)}d`;
    const problems = guard.findPlaceholders({
      ...resolvedConfig,
      EVMAIAgent: { address: mistyped, startBlock: 36720090 },
    });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /EVMAIAgent\.address/);
    assert.match(problems[0], /checksum/);
  });

  it("flags a mistyped digit too, since every letter's case comes from a hash of the whole address", () => {
    // VALID_ADDRESS with its first digit changed from 4 to 5; no letter is touched.
    const mistyped = `0x5${VALID_ADDRESS.slice(3)}`;
    assert.equal(mistyped.length, VALID_ADDRESS.length);
    const problems = guard.findPlaceholders({
      ...resolvedConfig,
      EVMAIAgent: { address: mistyped, startBlock: 36720090 },
    });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /EVMAIAgent\.address/);
    assert.match(problems[0], /checksum/);
  });

  it("flags an address written without a checksum, in lower case", () => {
    const problems = guard.findPlaceholders({
      ...resolvedConfig,
      EVMAIAgentEscrow: {
        address: OTHER_VALID_ADDRESS.toLowerCase(),
        startBlock: 36720090,
      },
    });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /EVMAIAgentEscrow\.address/);
    assert.match(problems[0], /checksum/);
  });

  it("flags a missing data source rather than throwing", () => {
    const problems = guard.findPlaceholders({
      network: "base",
      EVMAIAgent: resolvedConfig.EVMAIAgent,
    });
    assert.ok(problems.some((p) => p.includes("EVMAIAgentEscrow")));
  });
});

describe("checkMainnetConfirmed", () => {
  it('passes only on exactly "1"', () => {
    assert.equal(
      guard.checkMainnetConfirmed({ DEPLOY_MAINNET_CONFIRMED: "1" }),
      null,
    );
    for (const value of [undefined, "", "true", "yes", " 1"]) {
      const problem = guard.checkMainnetConfirmed({
        DEPLOY_MAINNET_CONFIRMED: value,
      });
      assert.ok(problem, `expected a problem for ${JSON.stringify(value)}`);
      assert.match(problem, /DEPLOY_MAINNET_CONFIRMED=1/);
    }
  });
});

describe("run", () => {
  const readResolved = () => resolvedConfig;
  const readPlaceholder = () => placeholderConfig;

  it("testnet: needs only the version label", () => {
    const result = guard.run(
      "testnet",
      { SUBGRAPH_VERSION: "v0.4.0" },
      readResolved,
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.problems, []);
  });

  it("testnet: fails without a version label and never asks for the mainnet confirm", () => {
    const result = guard.run("testnet", {}, readResolved);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes("SUBGRAPH_VERSION")));
    assert.ok(
      !result.problems.some((p) => p.includes("DEPLOY_MAINNET_CONFIRMED")),
    );
  });

  it("mainnet: refuses while the config holds placeholders, even when confirmed", () => {
    const result = guard.run(
      "mainnet",
      { SUBGRAPH_VERSION: "v1.0.0", DEPLOY_MAINNET_CONFIRMED: "1" },
      readPlaceholder,
    );
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes("EVMAIAgent.address")));
  });

  it("mainnet: refuses a resolved config without DEPLOY_MAINNET_CONFIRMED=1", () => {
    const result = guard.run(
      "mainnet",
      { SUBGRAPH_VERSION: "v1.0.0" },
      readResolved,
    );
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("DEPLOY_MAINNET_CONFIRMED=1")),
    );
  });

  it("mainnet: passes with a resolved config, a version label and the confirm", () => {
    const result = guard.run(
      "mainnet",
      { SUBGRAPH_VERSION: "v1.0.0", DEPLOY_MAINNET_CONFIRMED: "1" },
      readResolved,
    );
    assert.equal(result.ok, true);
  });

  it("reads the mainnet config from config/base-mainnet.json and the testnet one from config/base-testnet.json", () => {
    assert.equal(
      guard.configPathFor("mainnet"),
      path.join("config", "base-mainnet.json"),
    );
    assert.equal(
      guard.configPathFor("testnet"),
      path.join("config", "base-testnet.json"),
    );
  });

  it("rejects an unknown target", () => {
    assert.throws(
      () => guard.run("localnet", {}, readResolved),
      /testnet\|mainnet/,
    );
  });
});

describe("package scripts", () => {
  const { scripts } = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"),
  );

  it("deploy:testnet runs the guard first and passes --version-label from SUBGRAPH_VERSION to the testnet slug", () => {
    const cmd = scripts["deploy:testnet"];
    assert.ok(cmd.startsWith("node scripts/deploy-guard.js testnet &&"), cmd);
    assert.match(
      cmd,
      /graph deploy sense-ai-testnet --version-label "\$SUBGRAPH_VERSION"/,
    );
  });

  it("deploy:mainnet runs the guard first and passes --version-label from SUBGRAPH_VERSION to the mainnet slug", () => {
    const cmd = scripts["deploy:mainnet"];
    assert.ok(cmd.startsWith("node scripts/deploy-guard.js mainnet &&"), cmd);
    assert.match(
      cmd,
      /graph deploy sense-ai --version-label "\$SUBGRAPH_VERSION"/,
    );
  });

  it("no Studio deploy prompts interactively for a version label", () => {
    for (const [name, cmd] of Object.entries(scripts)) {
      if (
        !cmd.includes("graph deploy") ||
        cmd.includes("--node http://localhost")
      )
        continue;
      assert.match(
        cmd,
        /--version-label/,
        `${name} would prompt for a version label`,
      );
    }
  });
});

describe("single source of truth for addresses", () => {
  it("networks.json is gone — config/*.json via mustache is the only address source", () => {
    assert.equal(
      fs.existsSync(path.join(__dirname, "..", "networks.json")),
      false,
    );
  });
});
