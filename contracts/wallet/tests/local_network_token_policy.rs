//! Supported-token policy against a real local Soroban network (issue #1087).
//!
//! Deploys the wallet and two Stellar Asset Contracts, then checks on-chain that
//! only allowlisted tokens can be withdrawn. Needs the `stellar` CLI on `PATH`
//! and a running local network, so it is `#[ignore]`d by default instead of
//! passing silently when no network is available. See the README for setup.
//!
//! Environment variables:
//! - `WALLET_WASM` (required): path to the built wallet Wasm.
//! - `SOROBAN_NETWORK` (default `local`): network name known to `stellar`. Only
//!   use a disposable network: the test creates accounts and deploys contracts.

use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

/// `WalletError::UnsupportedToken` as reported by the host.
const UNSUPPORTED_TOKEN: &str = "Error(Contract, #15)";

struct Network {
    name: String,
    config_dir: String,
}

impl Network {
    fn run(&self, args: &[&str]) -> Output {
        Command::new("stellar")
            .args(args)
            .args(["--config-dir", &self.config_dir])
            .output()
            .expect("the `stellar` CLI must be installed")
    }

    fn ok(&self, args: &[&str]) -> String {
        let out = self.run(args);
        assert!(
            out.status.success(),
            "stellar {args:?} failed:\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    /// Create and fund a throwaway account, returning its address.
    fn account(&self, name: &str) -> String {
        self.ok(&["keys", "generate", name, "--fund", "--network", &self.name]);
        self.ok(&["keys", "address", name])
    }

    fn deploy_wallet(&self, wasm: &str, source: &str) -> String {
        self.ok(&[
            "contract",
            "deploy",
            "--wasm",
            wasm,
            "--source",
            source,
            "--network",
            &self.name,
        ])
    }

    /// Deploy the asset contract for `code` issued by `issuer`.
    fn deploy_asset(&self, code: &str, issuer: &str, source: &str) -> String {
        let asset = format!("{code}:{issuer}");
        self.ok(&[
            "contract",
            "asset",
            "deploy",
            "--asset",
            &asset,
            "--source",
            source,
            "--network",
            &self.name,
        ])
    }

    fn invoke(&self, contract: &str, source: &str, call: &[&str]) -> Output {
        let mut args = vec![
            "contract",
            "invoke",
            "--id",
            contract,
            "--source",
            source,
            "--network",
            &self.name,
            "--config-dir",
            &self.config_dir,
            "--",
        ];
        args.extend_from_slice(call);
        Command::new("stellar").args(args).output().unwrap()
    }

    fn invoke_ok(&self, contract: &str, source: &str, call: &[&str]) -> String {
        let out = self.invoke(contract, source, call);
        assert!(
            out.status.success(),
            "{call:?} failed:\n{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    fn assert_unsupported(&self, contract: &str, source: &str, call: &[&str]) {
        let out = self.invoke(contract, source, call);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success(), "{call:?} must be rejected");
        assert!(
            stderr.contains(UNSUPPORTED_TOKEN),
            "{call:?} must fail with {UNSUPPORTED_TOKEN}, got:\n{stderr}"
        );
    }

    fn balance(&self, token: &str, source: &str, holder: &str) -> String {
        self.invoke_ok(token, source, &["balance", "--id", holder])
            .trim_matches('"')
            .to_string()
    }
}

#[test]
#[ignore = "needs a local Soroban network; see contracts/wallet/README.md"]
fn only_allowlisted_tokens_can_be_withdrawn() {
    let wasm = std::env::var("WALLET_WASM").expect("set WALLET_WASM to the built wallet Wasm");
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    // Private config dir: the test never touches the developer's own keys.
    let config_dir = std::env::temp_dir().join(format!("wallet-token-policy-{nonce}"));
    std::fs::create_dir_all(&config_dir).unwrap();
    let net = Network {
        name: std::env::var("SOROBAN_NETWORK").unwrap_or_else(|_| "local".into()),
        config_dir: config_dir.to_str().unwrap().into(),
    };

    let owner = net.account("owner");
    let router = net.account("router");
    let issuer = net.account("issuer");

    let wallet = net.deploy_wallet(&wasm, "owner");
    let default_token = net.deploy_asset("DFLT", &issuer, "issuer");
    let second_token = net.deploy_asset("OTHR", &issuer, "issuer");
    for token in [&default_token, &second_token] {
        net.invoke_ok(
            token,
            "issuer",
            &["mint", "--to", &wallet, "--amount", "1000"],
        );
    }
    net.invoke_ok(
        &wallet,
        "owner",
        &[
            "initialize",
            "--owner",
            &owner,
            "--router",
            &router,
            "--token",
            &default_token,
        ],
    );

    // The issuer can receive its own asset without a trustline.
    let withdraw = |token: &str| -> Vec<String> {
        [
            "withdraw_token",
            "--token",
            token,
            "--to",
            &issuer,
            "--amount",
            "100",
        ]
        .map(String::from)
        .to_vec()
    };
    let default_call = withdraw(&default_token);
    let default_call: Vec<&str> = default_call.iter().map(String::as_str).collect();
    let second_call = withdraw(&second_token);
    let second_call: Vec<&str> = second_call.iter().map(String::as_str).collect();

    // The configured token works out of the box; any other token does not.
    net.invoke_ok(&wallet, "router", &default_call);
    assert_eq!(net.balance(&default_token, "owner", &wallet), "900");
    net.assert_unsupported(&wallet, "router", &second_call);
    assert_eq!(net.balance(&second_token, "owner", &wallet), "1000");

    // Once the owner allows it, the same call succeeds.
    // Bool contract arguments are flags in the CLI: present means true.
    net.invoke_ok(
        &wallet,
        "owner",
        &[
            "set_token_supported",
            "--token",
            &second_token,
            "--supported",
        ],
    );
    net.invoke_ok(&wallet, "router", &second_call);
    assert_eq!(net.balance(&second_token, "owner", &wallet), "900");

    // Revoking takes effect immediately.
    net.invoke_ok(
        &wallet,
        "owner",
        &["set_token_supported", "--token", &second_token],
    );
    net.assert_unsupported(&wallet, "router", &second_call);
    assert_eq!(net.balance(&second_token, "owner", &wallet), "900");

    std::fs::remove_dir_all(&config_dir).unwrap();
}
