use anchor_lang::prelude::*;

#[error_code]
pub enum TredioError {
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("this area is paused")]
    Paused,
    #[msg("not the owner or this account's session key")]
    NotAuthorized,
    #[msg("the session has expired")]
    SessionExpired,
    #[msg("the session may not do this")]
    ActionNotAllowed,
    #[msg("the session's daily USDC limit is reached")]
    DailyCapReached,
    #[msg("the session grant is out of bounds")]
    BadGrant,
    #[msg("not enough USDC")]
    InsufficientFunds,
    #[msg("amount must be above zero")]
    ZeroAmount,
    #[msg("a required signature instruction is missing")]
    MissingSignature,
    #[msg("malformed signature instruction")]
    BadSignature,
    #[msg("signed by the wrong key")]
    WrongSigner,
    #[msg("the signature covers other bytes")]
    WrongMessage,
    #[msg("malformed passkey assertion")]
    BadAssertion,
    #[msg("the passkey signed a different request")]
    WrongChallenge,
    #[msg("the activation ticket has expired")]
    TicketExpired,
    #[msg("bad signer set")]
    BadSignerSet,
    #[msg("only a wallet-owned account can do this with a wallet signature")]
    WrongOwnerKind,
    #[msg("only the admin can do this")]
    NotAdmin,
    #[msg("wrong token account")]
    WrongTokenAccount,
    #[msg("registry parameters out of range")]
    BadParams,
    #[msg("too many open expiries for this trend")]
    TooManyExpiries,
    #[msg("unknown trend")]
    UnknownTrend,
    #[msg("run id is not newer than the last accepted one")]
    StaleRun,
    #[msg("observation time outside the accepted window")]
    BadObservationTime,
    #[msg("listing number is not the next trend number")]
    WrongTrendNumber,
    #[msg("bad identifier")]
    BadIdentifier,
    #[msg("index out of bounds")]
    IndexOutOfBounds,
    #[msg("crypto trends need smart-money confirmation")]
    NoSmartMoneyConfirmation,
    #[msg("that slot holds a trend")]
    SlotTaken,
    #[msg("nothing to retire")]
    NothingToPoke,
    #[msg("malformed report")]
    BadReport,
    #[msg("not enough trusted signatures")]
    BelowThreshold,
    #[msg("series windows are 24 hours or 7 days")]
    BadWindow,
    #[msg("the previous series of this window has not expired")]
    SeriesStillOpen,
    #[msg("the trend is not active")]
    TrendNotActive,
    #[msg("the index is stale")]
    IndexStale,
    #[msg("the series is not trading")]
    SeriesClosed,
    #[msg("not enough outcome tokens")]
    InsufficientTokens,
    #[msg("the series is not settled")]
    NotSettled,
    #[msg("the series is already settled")]
    AlreadySettled,
    #[msg("the series has not expired")]
    NotExpired,
    #[msg("no settlement value yet, and the void grace period has not passed")]
    NotSettleable,
    #[msg("the book or its seats are full")]
    BookFull,
    #[msg("bad order")]
    BadOrder,
    #[msg("that is not this series' market")]
    WrongMarket,
    #[msg("this series already has a market")]
    MarketExists,
    #[msg("unknown order")]
    UnknownOrder,
    #[msg("leverage must be above 0 and at most 3x")]
    BadLeverage,
    #[msg("too many open positions")]
    TooManyPositions,
    #[msg("the position is not open")]
    NotOpen,
    #[msg("the trend is retired")]
    RetiredTrend,
    #[msg("the trend is not retired")]
    TrendNotRetired,
    #[msg("nothing pending")]
    NotPending,
    #[msg("no newer report yet")]
    NotYet,
    #[msg("the position is not below maintenance")]
    NotLiquidatable,
    #[msg("price impact above 20%")]
    PriceImpact,
    #[msg("output below the minimum")]
    Slippage,
    #[msg("not enough reserve")]
    InsufficientReserve,
    #[msg("the curve is not open")]
    CurveClosed,
    #[msg("the curve is not ready to graduate")]
    NotReady,
    #[msg("the market still holds orders, balances or fees")]
    MarketNotEmpty,
    #[msg("every session slot is taken; revoke one first")]
    SessionsFull,
    #[msg("the position still holds tokens")]
    PositionNotEmpty,
    #[msg("the zero address is not allowed here")]
    ZeroAddress,
    #[msg("the order rests close enough to the attention-implied value")]
    OrderInBand,
    #[msg("a perp position of the slot's retired trend is still open")]
    OpenPerps,
    #[msg("a series of the slot's retired trend has not settled yet")]
    UnsettledSeries,
    #[msg("this instruction checks signatures in its own transaction, so it must be called directly, not through another program")]
    NotTopLevel,
    #[msg("the operator may pause areas; only the admin resumes them")]
    ResumeNeedsAdmin,
    #[msg("not a trading account of the first layout")]
    NotFirstLayout,
    #[msg("only the admin pauses oracle reports")]
    ReportsPauseNeedsAdmin,
    #[msg("the run id is further ahead of the chain's clock than the lead allows")]
    RunIdAhead,
    #[msg("the account has not been extended yet")]
    NotExtended,
    #[msg("the account is already extended")]
    AlreadyExtended,
    #[msg("the attested signer must sign this, and has signed within the fallback window")]
    EnclaveRequired,
    #[msg("the attested signer must be a member of the signer set")]
    AttestedNotInSet,
    #[msg("a legacy perp position's count marker must be passed")]
    CountMarkerMissing,
    #[msg("this position is already counted in the pool's aggregates")]
    AlreadyCounted,
    #[msg("a slot's open positions are not all counted in the pool's aggregates")]
    NotReconciled,
}
