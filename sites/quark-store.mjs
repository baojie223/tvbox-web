// Hosted requests persist their scoped state through D1.
async function unavailable() { throw new Error('Windows 网盘会话存储不可用。'); }
export { unavailable as loadQuarkSession, unavailable as saveQuarkSession, unavailable as removeQuarkSession };
