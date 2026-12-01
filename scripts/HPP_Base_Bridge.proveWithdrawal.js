const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const cfg = require("./HPP_Base_Bridge.config");

/**
 * Proves a withdrawal of HPP from Base on Ethereum. Run on the Ethereum side, after
 * HPP_Base_Bridge.withdraw.js:
 *
 *   WITHDRAWAL_TX=0x... npx hardhat run scripts/HPP_Base_Bridge.proveWithdrawal.js --network sepolia
 *   ALLOW_MAINNET=true WITHDRAWAL_TX=0x... npx hardhat run scripts/HPP_Base_Bridge.proveWithdrawal.js --network mainnet
 *
 * WITHDRAWAL_TX   required, the Base transaction hash printed by the withdraw script
 * PROVE_WAIT_MIN  optional, how long to wait for a usable dispute game (default 90)
 *
 * The proof is made against a dispute game on Ethereum whose Base block is at or after
 * the withdrawal. It needs eth_getProof at exactly that Base block, and public Base RPCs
 * only serve eth_getProof for recent blocks. A game is posted when its block is already
 * close to that limit, so this script saves the proof data for the next expected game
 * blocks as soon as they exist (in cache/hpp_base_withdrawals), then waits for the game.
 * It can be stopped and started again; saved proof data is reused.
 */

const CACHE_DIR = path.join(__dirname, "..", "cache", "hpp_base_withdrawals");
const GAMES_TO_SCAN = 40;
const POLL_MS = 15000;
const TRANSIENT_ERRORS = ["TIMEOUT", "NETWORK_ERROR", "SERVER_ERROR", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function snapshotPath(l2ChainId, txHash, blockNumber) {
  return path.join(CACHE_DIR, `${l2ChainId}-${txHash.toLowerCase()}`, `${blockNumber}.json`);
}

function loadSnapshot(l2ChainId, txHash, blockNumber) {
  const file = snapshotPath(l2ChainId, txHash, blockNumber);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

/// Reads the Base block and the storage proof of the withdrawal at that block, and saves them.
async function takeSnapshot(l2Provider, l2ChainId, txHash, slot, blockNumber) {
  const tag = ethers.toQuantity(blockNumber);
  const [block, proof] = await Promise.all([
    l2Provider.send("eth_getBlockByNumber", [tag, false]),
    l2Provider.send("eth_getProof", [cfg.L2_TO_L1_MESSAGE_PASSER, [slot], tag]),
  ]);
  if (!block) throw new Error(`Base block ${blockNumber} does not exist yet.`);
  const snapshot = {
    blockNumber: Number(blockNumber),
    stateRoot: block.stateRoot,
    blockHash: block.hash,
    storageHash: proof.storageHash,
    slotValue: proof.storageProof[0].value,
    storageProof: proof.storageProof[0].proof,
  };
  const file = snapshotPath(l2ChainId, txHash, blockNumber);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2));
  return snapshot;
}

/// The output root a dispute game claims: keccak256(version, stateRoot, messagePasserStorageRoot, blockHash).
function outputRootOf(snapshot) {
  return ethers.keccak256(ethers.concat([ethers.ZeroHash, snapshot.stateRoot, snapshot.storageHash, snapshot.blockHash]));
}

/**
 * eth_getProof stops at a branch node when the leaf is small enough to be embedded in it.
 * The portal's trie verifier wants that leaf as its own proof element, so append it.
 */
function withEmbeddedLeaf(slot, proof) {
  const key = ethers.keccak256(slot).slice(2);
  const last = ethers.decodeRlp(proof[proof.length - 1]);
  if (last.length !== 17) return proof;
  for (const item of last) {
    if (Array.isArray(item)) {
      const suffix = item[0].slice(3); // drop "0x" and the path-prefix nibble
      if (key.endsWith(suffix)) return [...proof, ethers.encodeRlp(item)];
    }
  }
  return proof;
}

/**
 * Recent dispute games of the type the portal accepts, newest first. Goes back until it
 * has passed the withdrawal block and has two games (to learn how far apart their blocks are).
 */
async function recentGames(factory, respectedGameType, l1Provider, withdrawalBlock) {
  const count = await factory.gameCount();
  const games = [];
  for (let i = count - 1n; i >= 0n && count - i <= BigInt(GAMES_TO_SCAN); i--) {
    const { gameType, timestamp, proxy } = await factory.gameAtIndex(i);
    if (gameType !== respectedGameType) continue;
    const game = new ethers.Contract(proxy, cfg.DISPUTE_GAME_ABI, l1Provider);
    games.push({ index: i, proxy, createdAt: Number(timestamp), blockNumber: await game.l2SequenceNumber(), game });
    if (games.length >= 2 && games[games.length - 1].blockNumber < withdrawalBlock) break;
  }
  return games;
}

async function proveWithdrawal({ signer, pair, l2Provider, withdrawalTx, waitMinutes = 90 }) {
  const l1Provider = signer.provider;
  const withdrawal = await cfg.readWithdrawal(l2Provider, withdrawalTx);
  console.log("Withdrawal hash:", withdrawal.hash, "(Base block", withdrawal.blockNumber + ")");

  const portal = new ethers.Contract(pair.l1Portal, cfg.PORTAL_ABI, signer);
  if (await portal.finalizedWithdrawals(withdrawal.hash)) {
    console.log("This withdrawal is already finalized.");
    return null;
  }
  const proven = await portal.provenWithdrawals(withdrawal.hash, signer.address);
  if (proven.disputeGameProxy !== ethers.ZeroAddress) {
    console.log("Already proven by this account against dispute game", proven.disputeGameProxy);
    return null;
  }
  if (await portal.paused()) throw new Error("The OptimismPortal is paused.");

  const factory = new ethers.Contract(await portal.disputeGameFactory(), cfg.DISPUTE_GAME_FACTORY_ABI, l1Provider);
  const respectedGameType = await portal.respectedGameType();
  const have = (n) => loadSnapshot(pair.l2ChainId, withdrawalTx, n);
  const snap = (n) => takeSnapshot(l2Provider, pair.l2ChainId, withdrawalTx, withdrawal.slot, n);

  const deadline = Date.now() + waitMinutes * 60 * 1000;
  let chosen = null;
  let lastNote = "";
  while (!chosen) {
    try {
      const games = await recentGames(factory, respectedGameType, l1Provider, BigInt(withdrawal.blockNumber));
      if (games.length === 0) throw new Error(`No dispute game of type ${respectedGameType} was found.`);

      // A game at or after the withdrawal whose proof data we have, or can still get.
      // Oldest first: an older game resolves sooner.
      const candidates = games.filter((x) => x.blockNumber >= BigInt(withdrawal.blockNumber)).reverse();
      for (const g of candidates) {
        let snapshot = have(g.blockNumber);
        if (!snapshot) {
          try {
            snapshot = await snap(g.blockNumber);
          } catch (error) {
            continue; // the block is outside the RPC's proof window; wait for the next game
          }
        }
        chosen = { ...g, snapshot };
        break;
      }
      if (chosen) break;

      // Save proof data for the next expected game blocks while they are still recent.
      const spacing = games.length >= 2 ? games[0].blockNumber - games[1].blockNumber : 0n;
      const head = BigInt(await l2Provider.getBlockNumber());
      let waitingFor = "";
      if (spacing > 0n) {
        for (let next = games[0].blockNumber + spacing, n = 0; n < 4; next += spacing, n++) {
          if (next < BigInt(withdrawal.blockNumber)) continue;
          if (have(next)) {
            waitingFor = `the dispute game for Base block ${next} (proof data saved)`;
            break;
          }
          if (next > head) {
            waitingFor = `Base block ${next} (${next - head} blocks away)`;
            break;
          }
          try {
            await snap(next);
            console.log("Saved proof data for Base block", next.toString());
            waitingFor = `the dispute game for Base block ${next} (proof data saved)`;
            break;
          } catch (error) {
            // Usually the block is already too old for the RPC's proof window: try the next one.
            waitingFor = `a newer game (no proof data for Base block ${next}: ${error.shortMessage || error.message})`;
          }
        }
      }
      const note = `Waiting for ${waitingFor || "a dispute game at or after the withdrawal"}...`;
      if (note !== lastNote) console.log(note);
      lastNote = note;
    } catch (error) {
      // A dropped connection should not end a wait that can take an hour.
      if (!TRANSIENT_ERRORS.includes(error.code)) throw error;
      console.log(`RPC error (${error.code}), retrying...`);
    }
    if (Date.now() > deadline) {
      throw new Error(
        "No usable dispute game appeared in time. Run this script again; saved proof data is reused. " +
          "If it keeps failing, set the Base RPC URL to a node that serves eth_getProof for older blocks."
      );
    }
    await sleep(POLL_MS);
  }

  const { snapshot } = chosen;
  console.log(`Using dispute game #${chosen.index} at ${chosen.proxy} (Base block ${chosen.blockNumber})`);
  const rootClaim = await chosen.game.rootClaim();
  if (outputRootOf(snapshot) !== rootClaim) {
    throw new Error(`Output root mismatch: computed ${outputRootOf(snapshot)}, the game claims ${rootClaim}.`);
  }
  if (BigInt(snapshot.slotValue) !== 1n) {
    throw new Error(`The withdrawal is not recorded in the message passer at Base block ${chosen.blockNumber}.`);
  }

  const outputRootProof = {
    version: ethers.ZeroHash,
    stateRoot: snapshot.stateRoot,
    messagePasserStorageRoot: snapshot.storageHash,
    latestBlockhash: snapshot.blockHash,
  };
  const withdrawalProof = withEmbeddedLeaf(withdrawal.slot, snapshot.storageProof);
  const args = [withdrawal.tx, chosen.index, outputRootProof, withdrawalProof];

  await portal.proveWithdrawalTransaction.staticCall(...args);
  console.log("Proving the withdrawal on Ethereum...");
  const tx = await portal.proveWithdrawalTransaction(...args);
  console.log("Transaction:", tx.hash);
  const receipt = await tx.wait();

  const after = await portal.provenWithdrawals(withdrawal.hash, signer.address);
  if (!cfg.same(after.disputeGameProxy, chosen.proxy)) {
    throw new Error("The portal does not show this withdrawal as proven against the chosen game.");
  }
  console.log("Proven in block", receipt.blockNumber);

  let readyAt = null;
  try {
    readyAt = Number(await chosen.game.expectedResolution());
  } catch (error) {
    // not every game type exposes this
  }
  return { receipt, game: chosen.proxy, gameIndex: chosen.index, readyAt, withdrawalHash: withdrawal.hash };
}

async function main() {
  const hre = require("hardhat");
  const { chainId } = await hre.ethers.provider.getNetwork();
  const pair = cfg.pairFor(chainId, "l1");
  const signer = await cfg.requireSigner(hre.ethers);
  const l2Provider = await cfg.otherChainProvider(pair, "l2");

  console.log(`Route: ${pair.label}`);
  console.log("Account:", signer.address);
  const result = await proveWithdrawal({
    signer,
    pair,
    l2Provider,
    withdrawalTx: process.env.WITHDRAWAL_TX,
    waitMinutes: Number(process.env.PROVE_WAIT_MIN || 90),
  });
  if (!result) return;
  if (result.readyAt) {
    console.log("The dispute game is expected to resolve at", new Date(result.readyAt * 1000).toISOString());
  }
  console.log("Next: run HPP_Base_Bridge.finalizeWithdrawal.js with the same WITHDRAWAL_TX once the game has resolved.");
}

module.exports = { proveWithdrawal };

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
