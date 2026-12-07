//! Test kit: a LiteSVM with the programs loaded, a sender that reports compute and errors, and
//! helpers to build instructions from the programs' own argument types.
use anchor_lang::InstructionData;
use litesvm::LiteSVM;
use solana_address::Address;
use solana_clock::Clock;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub const NOW: i64 = 1_800_000_000;
pub const USDC: u64 = 1_000_000;

pub fn addr(p: anchor_lang::prelude::Pubkey) -> Address {
    Address::new_from_array(p.to_bytes())
}

pub fn pk(a: &Address) -> anchor_lang::prelude::Pubkey {
    anchor_lang::prelude::Pubkey::new_from_array(a.to_bytes())
}

pub fn tredio_id() -> Address {
    addr(tredio::ID)
}

pub fn faucet_id() -> Address {
    addr(tredio_faucet::ID)
}

pub fn system() -> Address {
    Address::default()
}

pub fn token_program() -> Address {
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".parse().unwrap()
}

pub fn ata_program() -> Address {
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL".parse().unwrap()
}

pub fn ix_sysvar() -> Address {
    "Sysvar1nstructions1111111111111111111111111".parse().unwrap()
}

pub fn pda(seeds: &[&[u8]], program: &Address) -> Address {
    Address::find_program_address(seeds, program).0
}

pub fn ata(owner: &Address, mint: &Address) -> Address {
    pda(&[owner.as_ref(), token_program().as_ref(), mint.as_ref()], &ata_program())
}

pub fn ix(program: Address, data: impl InstructionData, metas: Vec<AccountMeta>) -> Instruction {
    Instruction::new_with_bytes(program, &data.data(), metas)
}

pub fn w(a: Address) -> AccountMeta {
    AccountMeta::new(a, false)
}

pub fn r(a: Address) -> AccountMeta {
    AccountMeta::new_readonly(a, false)
}

pub fn ws(a: Address) -> AccountMeta {
    AccountMeta::new(a, true)
}

pub fn rs(a: Address) -> AccountMeta {
    AccountMeta::new_readonly(a, true)
}

/// Anchor's encoding of an absent optional account.
pub fn none() -> AccountMeta {
    r(tredio_id())
}

pub struct Sent {
    pub cu: u64,
    pub bytes: usize,
    pub logs: Vec<String>,
    pub err: Option<String>,
}

impl Sent {
    pub fn ok(&self) {
        assert!(self.err.is_none(), "{:?}\n{}", self.err, self.logs.join("\n"));
    }

    /// Asserts an Anchor error by its name in the logs.
    pub fn fails_with(&self, name: &str) {
        assert!(self.err.is_some(), "expected {name}, but it succeeded");
        assert!(self.logs.iter().any(|l| l.contains(name)), "expected {name}, got {:?}\n{}", self.err, self.logs.join("\n"));
    }

    /// Every event of type `T` the transaction emitted, in order.
    pub fn events<T: anchor_lang::Discriminator + anchor_lang::AnchorDeserialize>(&self) -> Vec<T> {
        use base64::Engine as _;
        self.logs
            .iter()
            .filter_map(|l| l.strip_prefix("Program data: "))
            .filter_map(|b| base64::engine::general_purpose::STANDARD.decode(b).ok())
            .filter(|d| d.len() >= 8 && d[..8] == *T::DISCRIMINATOR)
            .filter_map(|d| T::try_from_slice(&d[8..]).ok())
            .collect()
    }
}

pub fn upgradeable_loader() -> Address {
    Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111")
}

/// The program's data account under the upgradeable loader.
pub fn program_data(program: &Address) -> Address {
    pda(&[program.as_ref()], &upgradeable_loader())
}

/// Loads a program the way devnet holds it: a program account under the upgradeable loader that
/// points at its program data, whose upgrade authority is `authority`.
pub fn load_upgradeable(svm: &mut LiteSVM, id: Address, path: &str, authority: &Address) {
    let elf = std::fs::read(path).unwrap();
    let data_addr = program_data(&id);
    // UpgradeableLoaderState::ProgramData { slot, upgrade_authority_address } in bincode, then the ELF.
    let mut data = 3u32.to_le_bytes().to_vec();
    data.extend_from_slice(&0u64.to_le_bytes());
    data.push(1);
    data.extend_from_slice(authority.as_ref());
    data.extend_from_slice(&elf);
    let rent = svm.minimum_balance_for_rent_exemption(data.len());
    svm.set_account(data_addr, solana_account::Account { lamports: rent, data, owner: upgradeable_loader(), executable: false, rent_epoch: 0 }).unwrap();
    // UpgradeableLoaderState::Program { programdata_address }.
    let mut program = 2u32.to_le_bytes().to_vec();
    program.extend_from_slice(data_addr.as_ref());
    let rent = svm.minimum_balance_for_rent_exemption(program.len());
    svm.set_account(id, solana_account::Account { lamports: rent, data: program, owner: upgradeable_loader(), executable: true, rent_epoch: 0 }).unwrap();
}

pub struct World {
    pub svm: LiteSVM,
    pub payer: Keypair,
}

impl World {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        let payer = Keypair::new();
        let dir = format!("{}/../target/deploy", env!("CARGO_MANIFEST_DIR"));
        load_upgradeable(&mut svm, tredio_id(), &format!("{dir}/tredio.so"), &payer.pubkey());
        load_upgradeable(&mut svm, faucet_id(), &format!("{dir}/tredio_faucet.so"), &payer.pubkey());
        svm.airdrop(&payer.pubkey(), 1_000_000_000_000).unwrap();
        let mut w = World { svm, payer };
        w.set_time(NOW);
        w
    }

    pub fn set_time(&mut self, t: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        self.svm.set_sysvar(&c);
    }

    pub fn funded(&mut self) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        k
    }

    /// Sends with `fee_payer` paying; every other signer signs too.
    pub fn send_by(&mut self, fee_payer: &Keypair, signers: &[&Keypair], ixs: Vec<Instruction>) -> Sent {
        let grows = if extended() { to_extend(&ixs) } else { vec![] };
        let sent = self.send_plain(fee_payer, signers, ixs);
        // With TREDIO_EXTENDED=1 every registry and pool is extended right after it is created, so the
        // whole suite runs against extended accounts with every new rule off.
        if sent.err.is_none() {
            for (is_pool, registry) in grows {
                let grow = if is_pool { self.resize_pool_ix() } else { self.resize_registry_ix(registry.unwrap()) };
                let payer = self.payer.insecure_clone();
                self.send_plain(&payer, &[], vec![grow]).ok();
            }
        }
        sent
    }

    fn send_plain(&mut self, fee_payer: &Keypair, signers: &[&Keypair], ixs: Vec<Instruction>) -> Sent {
        let mut all = vec![ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)];
        all.extend(ixs);
        let msg = Message::new(&all, Some(&fee_payer.pubkey()));
        let mut keys: Vec<&Keypair> = vec![fee_payer];
        for s in signers {
            if s.pubkey() != fee_payer.pubkey() && !keys.iter().any(|k| k.pubkey() == s.pubkey()) {
                keys.push(s);
            }
        }
        self.svm.expire_blockhash();
        let tx = Transaction::new(&keys, msg, self.svm.latest_blockhash());
        let bytes = 1 + 64 * tx.signatures.len() + tx.message.serialize().len();
        match self.svm.send_transaction(tx) {
            Ok(m) => Sent { cu: m.compute_units_consumed, bytes, logs: m.logs, err: None },
            Err(f) => Sent { cu: f.meta.compute_units_consumed, bytes, logs: f.meta.logs, err: Some(format!("{:?}", f.err)) },
        }
    }

    pub fn send(&mut self, signers: &[&Keypair], ixs: Vec<Instruction>) -> Sent {
        let payer = self.payer.insecure_clone();
        self.send_by(&payer, signers, ixs)
    }

    pub fn account<T: anchor_lang::AccountDeserialize>(&self, a: &Address) -> T {
        let acc = self.svm.get_account(a).expect("account exists");
        T::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    pub fn token_balance(&self, a: &Address) -> u64 {
        let acc = self.svm.get_account(a).expect("token account exists");
        u64::from_le_bytes(acc.data[64..72].try_into().unwrap())
    }
}

impl Default for World {
    fn default() -> Self {
        Self::new()
    }
}

/// Whether this run extends every registry and pool as soon as it is created (`TREDIO_EXTENDED=1`).
pub fn extended() -> bool {
    std::env::var("TREDIO_EXTENDED").as_deref() == Ok("1")
}

/// Which accounts `ixs` create that a run with `TREDIO_EXTENDED=1` extends: (is the pool, registry).
fn to_extend(ixs: &[Instruction]) -> Vec<(bool, Option<Address>)> {
    use anchor_lang::Discriminator;
    let mut out = vec![];
    for i in ixs.iter().filter(|i| i.program_id == tredio_id()) {
        if i.data.starts_with(tredio::instruction::InitRegistry::DISCRIMINATOR) {
            out.push((false, Some(i.accounts[1].pubkey)));
        }
        if i.data.starts_with(tredio::instruction::InitPool::DISCRIMINATOR) {
            out.push((true, None));
        }
    }
    out
}

impl World {
    /// `resize_registry` for `registry`, paid by the kit's payer.
    pub fn resize_registry_ix(&self, registry: Address) -> Instruction {
        let config = pda(&[b"config"], &tredio_id());
        ix(tredio_id(), tredio::instruction::ResizeRegistry {}, vec![r(config), w(registry), ws(self.payer.pubkey()), r(system())])
    }

    /// `resize_pool`, paid by the kit's payer.
    pub fn resize_pool_ix(&self) -> Instruction {
        let config = pda(&[b"config"], &tredio_id());
        let c: tredio::state::Config = self.account(&config);
        let pool = pda(&[b"pool"], &tredio_id());
        ix(tredio_id(), tredio::instruction::ResizePool {}, vec![r(config), r(addr(c.registry)), w(pool), ws(self.payer.pubkey()), r(system())])
    }
}

/// The programs set up as on devnet: the faucet's test USDC, the config with a sponsor and a
/// ticket signer, and a passkey relying party of `localhost`.
pub struct Setup {
    pub w: World,
    pub mint: Address,
    pub config: Address,
    pub vault: Address,
    pub sponsor: Keypair,
    pub ticket_key: ed25519_dalek::SigningKey,
}

pub fn rp_hash() -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(b"localhost").into()
}

impl Setup {
    pub fn new() -> Self {
        let mut w = World::new();
        let admin = w.payer.insecure_clone();
        let faucet = pda(&[b"faucet"], &faucet_id());
        let mint = pda(&[b"usdc"], &faucet_id());
        w.send(
            &[],
            vec![ix(
                faucet_id(),
                tredio_faucet::instruction::Initialize {},
                vec![w_(faucet), w_(mint), ws(admin.pubkey()), r(faucet_id()), r(program_data(&faucet_id())), r(token_program()), r(system())],
            )],
        )
        .ok();
        let config = pda(&[b"config"], &tredio_id());
        let vault = pda(&[b"vault"], &tredio_id());
        let sponsor = w.funded();
        let ticket_key = ed25519_dalek::SigningKey::generate(&mut rand::rngs::OsRng);
        let args = tredio::instructions::ConfigUpdate {
            treasury: pk(&admin.pubkey()),
            sponsor: pk(&sponsor.pubkey()),
            ticket_signer: anchor_lang::prelude::Pubkey::new_from_array(ticket_key.verifying_key().to_bytes()),
            rp_id_hash: rp_hash(),
            paused: 0,
            test_window: 600,
            taker_fee_bps: 30,
        };
        w.send(
            &[],
            vec![ix(
                tredio_id(),
                tredio::instruction::Initialize { args },
                vec![w_(config), r(mint), w_(vault), ws(admin.pubkey()), r(tredio_id()), r(program_data(&tredio_id())), r(token_program()), r(system())],
            )],
        )
        .ok();
        Setup { w, mint, config, vault, sponsor, ticket_key }
    }

    /// Test USDC from the faucet into `wallet`'s associated token account.
    pub fn drip(&mut self, wallet: &Keypair, amount: u64) -> Sent {
        let faucet = pda(&[b"faucet"], &faucet_id());
        let claim = pda(&[b"claim", wallet.pubkey().as_ref()], &faucet_id());
        let dest = ata(&wallet.pubkey(), &self.mint);
        let payer = self.w.payer.insecure_clone();
        self.w.send(
            &[wallet],
            vec![ix(
                faucet_id(),
                tredio_faucet::instruction::Drip { amount },
                vec![r(faucet), w_(self.mint), w_(claim), rs(wallet.pubkey()), w_(dest), ws(payer.pubkey()), r(token_program()), r(ata_program()), r(system())],
            )],
        )
    }

    /// Test USDC beyond the faucet's daily limit, through the faucet admin (the team's liquidity path).
    pub fn fund(&mut self, wallet: &Keypair, amount: u64) {
        self.drip(wallet, 1).ok();
        let faucet = pda(&[b"faucet"], &faucet_id());
        let dest = ata(&wallet.pubkey(), &self.mint);
        let admin = self.w.payer.insecure_clone();
        self.w
            .send(
                &[],
                vec![ix(
                    faucet_id(),
                    tredio_faucet::instruction::AdminMint { amount: amount - 1 },
                    vec![r(faucet), w(self.mint), w(dest), rs(admin.pubkey()), r(token_program())],
                )],
            )
            .ok();
    }

    pub fn account_of(wallet: &Address) -> Address {
        pda(&[b"acct", wallet.as_ref()], &tredio_id())
    }

    /// Opens `wallet`'s account with the wallet paying its own rent.
    pub fn open(&mut self, wallet: &Keypair) -> Address {
        let acct = Self::account_of(&wallet.pubkey());
        let s = self.w.send_by(
            &wallet.insecure_clone(),
            &[wallet],
            vec![ix(
                tredio_id(),
                tredio::instruction::OpenWalletAccount { ticket_expires: 0 },
                vec![r(self.config), w_(acct), rs(wallet.pubkey()), ws(wallet.pubkey()), r(ix_sysvar()), r(system())],
            )],
        );
        s.ok();
        acct
    }

    pub fn deposit(&mut self, acct: Address, depositor: &Keypair, amount: u64) -> Sent {
        let src = ata(&depositor.pubkey(), &self.mint);
        self.w.send(
            &[depositor],
            vec![ix(
                tredio_id(),
                tredio::instruction::Deposit { amount },
                vec![r(self.config), w_(acct), w_(self.vault), w_(src), rs(depositor.pubkey()), r(token_program())],
            )],
        )
    }

    /// The ed25519 precompile instruction carrying a backend ticket over `message`.
    pub fn ticket_ix(&self, message: &[u8]) -> Instruction {
        ed25519_ix(&self.ticket_key, message)
    }
}

impl Default for Setup {
    fn default() -> Self {
        Self::new()
    }
}

pub fn w_(a: Address) -> AccountMeta {
    w(a)
}

/// An Ed25519 precompile instruction with one signature whose key, signature and message are all
/// inside the instruction.
pub fn ed25519_ix(key: &ed25519_dalek::SigningKey, message: &[u8]) -> Instruction {
    use ed25519_dalek::Signer as _;
    let header = 2 + 14;
    let (pk_off, sig_off, msg_off) = (header as u16, header as u16 + 32, header as u16 + 96);
    let mut d = vec![1u8, 0];
    for v in [sig_off, u16::MAX, pk_off, u16::MAX, msg_off, message.len() as u16, u16::MAX] {
        d.extend(v.to_le_bytes());
    }
    d.extend(key.verifying_key().to_bytes());
    d.extend(key.sign(message).to_bytes());
    d.extend(message);
    Instruction::new_with_bytes("Ed25519SigVerify111111111111111111111111111".parse().unwrap(), &d, vec![])
}
