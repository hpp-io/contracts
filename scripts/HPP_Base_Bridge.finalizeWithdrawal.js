const { ethers } = require("ethers");
const cfg = require("./HPP_Base_Bridge.config");

/**
 * Finalizes a proven withdrawal of HPP from Base, releasing the HPP on Ethereum.
 * Run on the Ethereum side, after HPP_Base_Bridge.proveWithdrawal.js and once the
 * dispute game it was proven against has resolved:
 *
 *   WITHDRAWAL_TX=0x... npx hardhat run scripts/HPP_Base_Bridge.finalizeWithdrawal.js --network sepolia
 *   ALLOW_MAINNET=true WITHDRAWAL_TX=0x... npx hardhat run scripts/HPP_Base_Bridge.finalizeWithdrawal.js --network mainnet
 *
 * WITHDRAWAL_TX    required, the Base transaction hash printed by the withdraw script
 * PROOF_SUBMITTER  optional, the account that proved the withdrawal (default: the sender).
 *                  Any account can finalize a withdrawal that another account proved.
 */

const ERC20_BRIDGE_FINALIZED =
  "event ERC20BridgeFinalized(address indexed localToken, address indexed remoteToken, address indexed from, address to, uint256 amount, bytes extraData)";

async function finalizeWithdrawal({ signer, pair, l2Provider, withdrawalTx, proofSubmitter }) {
  const l1Provider = signer.provider;
  const withdrawal = await cfg.readWithdrawal(l2Provider, withdrawalTx);
  const submitter = proofSubmitter || signer.address;
  console.log("Withdrawal hash:", withdrawal.hash);

  const portal = new ethers.Contract(pair.l1Portal, cfg.PORTAL_ABI, signer);
  if (await portal.finalizedWithdrawals(withdrawal.hash)) {
    console.log("This withdrawal is already finalized.");
    return null;
  }
  const proven = await portal.provenWithdrawals(withdrawal.hash, submitter);
  if (proven.disputeGameProxy === ethers.ZeroAddress) {
    throw new Error(`${submitter} has not proven this withdrawal. Run HPP_Base_Bridge.proveWithdrawal.js first.`);
  }
  console.log("Proven against dispute game", proven.disputeGameProxy, "at", new Date(Number(proven.timestamp) * 1000).toISOString());

  // The portal says whether the withdrawal can be finalized now.
  try {
    await portal.checkWithdrawal(withdrawal.hash, submitter);
  } catch (error) {
    const game = new ethers.Contract(proven.disputeGameProxy, cfg.DISPUTE_GAME_ABI, l1Provider);
    let detail = "";
    try {
      const readyAt = Number(await game.expectedResolution());
      detail = ` The dispute game is expected to resolve at ${new Date(readyAt * 1000).toISOString()}.`;
    } catch (ignored) {
      // not every game type exposes this
    }
    // Until the game has resolved the portal answers OptimismPortal_InvalidRootClaim.
    let reason = error.revert?.name;
    const data = error.data || error.info?.error?.data;
    if (!reason && typeof data === "string") {
      try {
        reason = portal.interface.parseError(data)?.name;
      } catch (ignored) {
        // not one of the portal's known errors
      }
    }
    reason = reason || error.shortMessage || error.message;
    throw new Error(`The withdrawal cannot be finalized yet (${reason}).${detail}`);
  }

  const useExternalProof = !cfg.same(submitter, signer.address);
  const method = useExternalProof ? "finalizeWithdrawalTransactionExternalProof" : "finalizeWithdrawalTransaction";
  const args = useExternalProof ? [withdrawal.tx, submitter] : [withdrawal.tx];

  await portal[method].staticCall(...args);
  console.log("Finalizing the withdrawal on Ethereum...");
  const tx = await portal[method](...args);
  console.log("Transaction:", tx.hash);
  const receipt = await tx.wait();
  console.log("Finalized in block", receipt.blockNumber);

  // The portal marks the withdrawal finalized even when the bridge call inside it fails,
  // so check that the L1 bridge really released the HPP.
  const iface = new ethers.Interface([ERC20_BRIDGE_FINALIZED]);
  const released = receipt.logs
    .filter((log) => cfg.same(log.address, pair.l1Bridge))
    .map((log) => iface.parseLog(log))
    .find((event) => event && cfg.same(event.args.localToken, pair.l1Token));
  if (!released) {
    throw new Error(
      "The withdrawal was finalized but the L1 bridge did not release HPP in this transaction. " +
        "The message can be replayed through the L1CrossDomainMessenger."
    );
  }
  console.log(`Released ${ethers.formatEther(released.args.amount)} HPP to ${released.args.to}`);
  return { receipt, amount: released.args.amount, to: released.args.to };
}

async function main() {
  const hre = require("hardhat");
  const { chainId } = await hre.ethers.provider.getNetwork();
  const pair = cfg.pairFor(chainId, "l1");
  const signer = await cfg.requireSigner(hre.ethers);
  const l2Provider = await cfg.otherChainProvider(pair, "l2");

  let proofSubmitter;
  if (process.env.PROOF_SUBMITTER) {
    if (!ethers.isAddress(process.env.PROOF_SUBMITTER)) {
      throw new Error(`PROOF_SUBMITTER is not a valid address: ${process.env.PROOF_SUBMITTER}`);
    }
    proofSubmitter = ethers.getAddress(process.env.PROOF_SUBMITTER);
  }

  console.log(`Route: ${pair.label}`);
  console.log("Account:", signer.address);
  await finalizeWithdrawal({ signer, pair, l2Provider, withdrawalTx: process.env.WITHDRAWAL_TX, proofSubmitter });
}

module.exports = { finalizeWithdrawal };

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
