export interface SectorDef {
  etf: string;
  name: string;
  keywords: string[];
}

export interface TickerGraphNode {
  symbol: string;
  name: string;
  sectorEtf: string;
  peers: string[];
  suppliers: string[];
  aliases: string[];
}

export const SECTORS: Record<string, SectorDef> = {
  XLK: { etf: 'XLK', name: 'Technology', keywords: ['semiconductor', 'chip', 'ai ', 'cloud', 'software', 'saas', 'datacenter', 'gpu', 'hardware', 'cybersecurity', 'tech'] },
  XLC: { etf: 'XLC', name: 'Communication Services', keywords: ['streaming', 'advertising', 'ad spend', 'telecom', 'wireless', 'social media', 'search', 'media'] },
  XLY: { etf: 'XLY', name: 'Consumer Discretionary', keywords: ['retail', 'e-commerce', 'ev ', 'electric vehicle', 'automaker', 'travel', 'hotel', 'restaurant', 'consumer spending'] },
  XLP: { etf: 'XLP', name: 'Consumer Staples', keywords: ['grocery', 'beverage', 'household', 'packaged food', 'staples', 'supermarket'] },
  XLE: { etf: 'XLE', name: 'Energy', keywords: ['crude', 'wti', 'brent', 'opec', 'oil', 'natural gas', 'lng', 'refiner', 'drilling', 'pipeline', 'energy'] },
  XLF: { etf: 'XLF', name: 'Financials', keywords: ['bank', 'lending', 'net interest', 'credit card', 'brokerage', 'insurer', 'capital markets', 'fintech', 'deposit', 'mortgage'] },
  XLV: { etf: 'XLV', name: 'Health Care', keywords: ['fda', 'pharma', 'biotech', 'clinical trial', 'medicare', 'glp-1', 'hospital', 'health insurer', 'drug'] },
  XLI: { etf: 'XLI', name: 'Industrials', keywords: ['aerospace', 'defense', 'airline', 'freight', 'railroad', 'machinery', 'manufacturing', 'industrial', 'logistics'] },
  XLB: { etf: 'XLB', name: 'Materials', keywords: ['copper', 'lithium', 'steel', 'gold', 'mining', 'chemicals', 'aluminum', 'materials'] },
  XLRE: { etf: 'XLRE', name: 'Real Estate', keywords: ['reit', 'real estate', 'commercial property', 'housing', 'mortgage rate', 'rent', 'data center reit'] },
  XLU: { etf: 'XLU', name: 'Utilities', keywords: ['utility', 'power grid', 'electricity', 'nuclear power', 'regulated utility', 'power demand'] },
};

export const TICKER_GRAPH: Record<string, TickerGraphNode> = {
  NVDA: { symbol: 'NVDA', name: 'Nvidia', sectorEtf: 'XLK', peers: ['AMD', 'AVGO', 'INTC', 'QCOM', 'MRVL'], suppliers: ['TSM', 'ASML', 'MU', 'SKH', 'SMCI', 'VRT'], aliases: ['nvidia', 'geforce', 'blackwell', 'cuda', 'jensen huang'] },
  AAPL: { symbol: 'AAPL', name: 'Apple', sectorEtf: 'XLK', peers: ['MSFT', 'GOOGL', 'META', 'AMZN'], suppliers: ['TSM', 'QCOM', 'AVGO', 'SWKS', 'QRVO', 'CRUS', 'TXN'], aliases: ['apple', 'iphone', 'ipad', 'macbook', 'tim cook', 'app store'] },
  MSFT: { symbol: 'MSFT', name: 'Microsoft', sectorEtf: 'XLK', peers: ['AAPL', 'GOOGL', 'AMZN', 'ORCL', 'CRM'], suppliers: ['NVDA', 'AMD', 'ANET', 'VRT', 'EQIX'], aliases: ['microsoft', 'azure', 'copilot', 'satya nadella', 'windows'] },
  GOOGL: { symbol: 'GOOGL', name: 'Alphabet', sectorEtf: 'XLC', peers: ['META', 'MSFT', 'AMZN', 'AAPL'], suppliers: ['AVGO', 'NVDA', 'TSM', 'ANET'], aliases: ['alphabet', 'google', 'youtube', 'waymo', 'deepmind', 'gemini'] },
  GOOG: { symbol: 'GOOG', name: 'Alphabet', sectorEtf: 'XLC', peers: ['META', 'MSFT', 'AMZN', 'AAPL'], suppliers: ['AVGO', 'NVDA', 'TSM', 'ANET'], aliases: ['alphabet', 'google', 'youtube', 'waymo'] },
  AMZN: { symbol: 'AMZN', name: 'Amazon', sectorEtf: 'XLY', peers: ['WMT', 'MSFT', 'GOOGL', 'SHOP', 'TGT'], suppliers: ['NVDA', 'MRVL', 'UPS', 'FDX', 'RIVN'], aliases: ['amazon', 'aws', 'prime', 'andy jassy'] },
  META: { symbol: 'META', name: 'Meta Platforms', sectorEtf: 'XLC', peers: ['GOOGL', 'SNAP', 'PINS', 'RDDT', 'NFLX'], suppliers: ['NVDA', 'AVGO', 'ANET', 'TSM'], aliases: ['meta', 'facebook', 'instagram', 'whatsapp', 'zuckerberg'] },
  TSLA: { symbol: 'TSLA', name: 'Tesla', sectorEtf: 'XLY', peers: ['RIVN', 'F', 'GM', 'TM', 'BYDDY'], suppliers: ['PANW', 'ALB', 'NVDA', 'STM', 'ON'], aliases: ['tesla', 'elon musk', 'cybertruck', 'robotaxi', 'fsd'] },
  AMD: { symbol: 'AMD', name: 'AMD', sectorEtf: 'XLK', peers: ['NVDA', 'INTC', 'AVGO', 'QCOM'], suppliers: ['TSM', 'ASML', 'MU', 'KLAC'], aliases: ['amd', 'advanced micro', 'lisa su', 'ryzen', 'epyc'] },
  AVGO: { symbol: 'AVGO', name: 'Broadcom', sectorEtf: 'XLK', peers: ['NVDA', 'AMD', 'MRVL', 'QCOM', 'TXN'], suppliers: ['TSM', 'ASML', 'AMAT', 'LRCX'], aliases: ['broadcom', 'vmware', 'hock tan'] },
  TSM: { symbol: 'TSM', name: 'TSMC', sectorEtf: 'XLK', peers: ['INTC', 'GFS', 'UMC'], suppliers: ['ASML', 'AMAT', 'LRCX', 'KLAC'], aliases: ['tsmc', 'taiwan semiconductor'] },
  PLTR: { symbol: 'PLTR', name: 'Palantir', sectorEtf: 'XLK', peers: ['SNOW', 'DDOG', 'AI', 'MSFT', 'ORCL'], suppliers: ['MSFT', 'AMZN', 'GOOGL'], aliases: ['palantir', 'alex karp', 'aip'] },
  HOOD: { symbol: 'HOOD', name: 'Robinhood', sectorEtf: 'XLF', peers: ['SCHW', 'IBKR', 'COIN', 'SOFI'], suppliers: ['AWS', 'NDAQ'], aliases: ['robinhood', 'vlad tenev'] },
  SOFI: { symbol: 'SOFI', name: 'SoFi Technologies', sectorEtf: 'XLF', peers: ['HOOD', 'LC', 'ALLY', 'NU', 'AFRM'], suppliers: ['MA', 'V'], aliases: ['sofi', 'anthony noto'] },
  COIN: { symbol: 'COIN', name: 'Coinbase', sectorEtf: 'XLF', peers: ['HOOD', 'MSTR', 'MARA', 'RIOT'], suppliers: ['AMZN', 'CRCL'], aliases: ['coinbase', 'brian armstrong'] },
  JPM: { symbol: 'JPM', name: 'JPMorgan Chase', sectorEtf: 'XLF', peers: ['BAC', 'WFC', 'C', 'GS', 'MS'], suppliers: ['FIS', 'FI'], aliases: ['jpmorgan', 'jamie dimon', 'chase'] },
  V: { symbol: 'V', name: 'Visa', sectorEtf: 'XLF', peers: ['MA', 'AXP', 'PYPL', 'XYZ'], suppliers: ['FIS', 'FI'], aliases: ['visa'] },
  MA: { symbol: 'MA', name: 'Mastercard', sectorEtf: 'XLF', peers: ['V', 'AXP', 'PYPL'], suppliers: ['FIS', 'FI'], aliases: ['mastercard'] },
  XOM: { symbol: 'XOM', name: 'Exxon Mobil', sectorEtf: 'XLE', peers: ['CVX', 'COP', 'SLB', 'OXY'], suppliers: ['SLB', 'HAL', 'BKR'], aliases: ['exxon', 'exxonmobil'] },
  CVX: { symbol: 'CVX', name: 'Chevron', sectorEtf: 'XLE', peers: ['XOM', 'COP', 'OXY', 'BP'], suppliers: ['SLB', 'HAL', 'BKR'], aliases: ['chevron'] },
  LLY: { symbol: 'LLY', name: 'Eli Lilly', sectorEtf: 'XLV', peers: ['NVO', 'JNJ', 'ABBV', 'MRK', 'PFE'], suppliers: ['TMO', 'DHR', 'CTLT'], aliases: ['eli lilly', 'mounjaro', 'zepbound'] },
  UNH: { symbol: 'UNH', name: 'UnitedHealth', sectorEtf: 'XLV', peers: ['ELV', 'CVS', 'CI', 'HUM'], suppliers: ['MCK', 'COR'], aliases: ['unitedhealth', 'optum'] },
  WMT: { symbol: 'WMT', name: 'Walmart', sectorEtf: 'XLP', peers: ['COST', 'TGT', 'AMZN', 'KR'], suppliers: ['PG', 'PEP', 'KO'], aliases: ['walmart'] },
  COST: { symbol: 'COST', name: 'Costco', sectorEtf: 'XLP', peers: ['WMT', 'TGT', 'BJ'], suppliers: ['PG', 'PEP', 'KO'], aliases: ['costco'] },
  DAL: { symbol: 'DAL', name: 'Delta Air Lines', sectorEtf: 'XLI', peers: ['UAL', 'AAL', 'LUV'], suppliers: ['BA', 'GE', 'RTX'], aliases: ['delta air', 'delta airlines'] },
  BA: { symbol: 'BA', name: 'Boeing', sectorEtf: 'XLI', peers: ['LMT', 'RTX', 'NOC', 'GD'], suppliers: ['GE', 'SPR', 'HWM', 'TDG'], aliases: ['boeing'] },
  SPY: { symbol: 'SPY', name: 'S&P 500 ETF', sectorEtf: 'XLK', peers: ['VOO', 'IVV', 'QQQ', 'IWM'], suppliers: [], aliases: ['s&p 500', 'sp500'] },
  VOO: { symbol: 'VOO', name: 'Vanguard S&P 500 ETF', sectorEtf: 'XLK', peers: ['SPY', 'IVV', 'VTI', 'QQQ'], suppliers: [], aliases: ['s&p 500', 'voo'] },
  VTI: { symbol: 'VTI', name: 'Vanguard Total Stock Market ETF', sectorEtf: 'XLK', peers: ['SPY', 'VOO', 'ITOT'], suppliers: [], aliases: ['total market', 'vti'] },
  QQQ: { symbol: 'QQQ', name: 'Invesco QQQ', sectorEtf: 'XLK', peers: ['QQQM', 'SPY', 'XLK', 'SMH'], suppliers: [], aliases: ['nasdaq 100', 'nasdaq-100', 'qqq'] },
  SCHD: { symbol: 'SCHD', name: 'Schwab US Dividend Equity ETF', sectorEtf: 'XLF', peers: ['VYM', 'VIG', 'DGRO'], suppliers: [], aliases: ['dividend etf', 'schd'] },
  IBIT: { symbol: 'IBIT', name: 'iShares Bitcoin Trust', sectorEtf: 'XLF', peers: ['FBTC', 'COIN', 'MSTR'], suppliers: [], aliases: ['bitcoin', 'btc', 'spot bitcoin etf'] },
  AAOI: { symbol: 'AAOI', name: 'Applied Optoelectronics', sectorEtf: 'XLK', peers: ['COHR', 'LITE', 'FN', 'CIEN', 'ANET'], suppliers: ['TSM', 'AMZN', 'MSFT', 'NVDA'], aliases: ['applied optoelectronics', 'aaoi', 'optical transceiver', '800g', '1.6t', 'datacenter optics', 'photonics'] },
  EPU: { symbol: 'EPU', name: 'iShares MSCI Peru ETF', sectorEtf: 'XLB', peers: ['SCCO', 'FCX', 'BAP', 'ILF'], suppliers: [], aliases: ['peru', 'peruvian', 'southern copper', 'credicorp', 'copper prices', 'copper surges', 'copper falls', 'copper'] },
  EWJ: { symbol: 'EWJ', name: 'iShares MSCI Japan ETF', sectorEtf: 'XLI', peers: ['DXJ', 'TM', 'SONY', 'MUFG'], suppliers: [], aliases: ['japan', 'japanese', 'nikkei', 'topix', 'bank of japan', 'boj', 'japanese yen', 'usd/jpy', 'tokyo', 'ueda'] },
  KORU: { symbol: 'KORU', name: 'Direxion South Korea Bull 3X', sectorEtf: 'XLK', peers: ['EWY', 'MU', 'TSM', 'NVDA'], suppliers: [], aliases: ['south korea', 'korean', 'kospi', 'samsung', 'sk hynix', 'hbm', 'seoul', 'bank of korea', 'korean won'] },
  RSP: { symbol: 'RSP', name: 'S&P 500 Equal Weight ETF', sectorEtf: 'XLI', peers: ['SPY', 'IWM', 'VTI'], suppliers: [], aliases: ['equal weight', 'equal-weight', 'market breadth', 'breadth'] },
  'SP.500.INDEX.PL.CL.D': { symbol: 'SP.500.INDEX.PL.CL.D', name: 'S&P 500 Index Fund', sectorEtf: 'XLK', peers: ['SPY', 'VOO', 'IVV'], suppliers: [], aliases: ['s&p 500', 'sp500'] },
  'SP.INTL.INDEX.D': { symbol: 'SP.INTL.INDEX.D', name: 'International Index Fund', sectorEtf: 'XLI', peers: ['VXUS', 'EFA', 'EWJ', 'EWY'], suppliers: [], aliases: ['international stocks', 'msci eafe', 'stoxx 600', 'european stocks', 'emerging markets'] },
  'SP.SMALL.CP.IND.CL.D': { symbol: 'SP.SMALL.CP.IND.CL.D', name: 'Small Cap Index Fund', sectorEtf: 'XLI', peers: ['IWM', 'VB', 'IJR'], suppliers: [], aliases: ['small cap', 'small-cap', 'russell 2000', 'iwm'] },
};

export interface MacroRule {
  theme: 'rates' | 'dollar' | 'oil' | 'crypto_rules';
  upPatterns: RegExp[];
  downPatterns: RegExp[];
  whenUp: Array<{ etf: string; direction: 'bullish' | 'bearish'; rationale: string }>;
  whenDown: Array<{ etf: string; direction: 'bullish' | 'bearish'; rationale: string }>;
}

export const MACRO_ROTATION_RULES: MacroRule[] = [
  {
    theme: 'rates',
    upPatterns: [
      /\b(hawkish|rate hike|higher for longer|yields? (surge|jump|spike|climb|rise)|10-year.*(higher|jumps|surges|above)|hot (cpi|pce|inflation)|fed.*(delay|pause cuts|hold steady))\b/i,
    ],
    downPatterns: [
      /\b(dovish|rate cut|cuts? rates|yields? (fall|drop|plunge|slide|tumble)|cool(er|ing)? (cpi|pce|inflation)|disinflation|fed.*(pivot|ease|cut))\b/i,
    ],
    whenUp: [
      { etf: 'XLF', direction: 'bullish', rationale: 'Higher yields support bank net interest margins.' },
      { etf: 'XLRE', direction: 'bearish', rationale: 'Higher rates increase REIT financing costs and cap-rate pressure.' },
      { etf: 'XLK', direction: 'bearish', rationale: 'Higher discount rates compress long-duration tech multiples.' },
      { etf: 'XLU', direction: 'bearish', rationale: 'Rising bond yields compete with utility dividend yields.' },
    ],
    whenDown: [
      { etf: 'XLK', direction: 'bullish', rationale: 'Lower yields expand multiples on long-duration growth equities.' },
      { etf: 'XLRE', direction: 'bullish', rationale: 'Lower financing rates directly relieve real estate valuations.' },
      { etf: 'XLU', direction: 'bullish', rationale: 'Falling yields make defensive utility payouts more attractive.' },
      { etf: 'XLF', direction: 'bearish', rationale: 'Lower short-term rates can compress bank net interest margins.' },
    ],
  },
  {
    theme: 'dollar',
    upPatterns: [
      /\b(dollar (surges|rallies|jumps|climbs|strengthens|hits .*high)|dxy.*(up|higher|surge|rally)|greenback (gains|rallies|strengthens))\b/i,
    ],
    downPatterns: [
      /\b(dollar (falls|drops|slides|weakens|tumbles|hits .*low)|dxy.*(down|lower|drop|slide)|greenback (falls|weakens|slides))\b/i,
    ],
    whenUp: [
      { etf: 'XLP', direction: 'bullish', rationale: 'Stronger dollar favors domestic defensive staples.' },
      { etf: 'XLB', direction: 'bearish', rationale: 'Stronger dollar pressures dollar-denominated commodities and materials.' },
      { etf: 'XLK', direction: 'bearish', rationale: 'Stronger dollar creates FX translation headwinds for multinational tech.' },
    ],
    whenDown: [
      { etf: 'XLB', direction: 'bullish', rationale: 'Weaker dollar boosts commodities and materials pricing.' },
      { etf: 'XLK', direction: 'bullish', rationale: 'Weaker dollar creates FX tailwinds for international tech revenue.' },
      { etf: 'XLI', direction: 'bullish', rationale: 'Weaker dollar improves competitiveness for US industrial exporters.' },
    ],
  },
  {
    theme: 'oil',
    upPatterns: [
      /\b((oil|crude|wti|brent) (surges|jumps|spikes|rallies|climbs|soars)|opec.*(cut|tighten)|hormuz|supply disruption.*oil|middle east.*(oil|crude))\b/i,
    ],
    downPatterns: [
      /\b((oil|crude|wti|brent) (falls|drops|plunges|slides|tumbles|slumps)|opec.*(boost|increase|raise output)|oil glut|crude oversupply)\b/i,
    ],
    whenUp: [
      { etf: 'XLE', direction: 'bullish', rationale: 'Higher crude prices directly lift energy producer cash flows.' },
      { etf: 'XLI', direction: 'bearish', rationale: 'Higher fuel costs pressure airlines, freight, and transport margins.' },
      { etf: 'XLY', direction: 'bearish', rationale: 'Higher gasoline prices act as a tax on discretionary spending.' },
    ],
    whenDown: [
      { etf: 'XLE', direction: 'bearish', rationale: 'Lower crude prices compress upstream energy earnings.' },
      { etf: 'XLI', direction: 'bullish', rationale: 'Cheaper jet fuel and diesel directly aid transport and industrial margins.' },
      { etf: 'XLY', direction: 'bullish', rationale: 'Lower energy costs free up household discretionary spending.' },
    ],
  },
  {
    theme: 'crypto_rules',
    upPatterns: [
      /\b((sec|cftc|congress|senate|house|treasury|occ|fdic).*(approve|clarity|stablecoin|crypto bill|bitcoin etf|custody|allow.*crypto|drop.*suit)|pro-crypto|strategic bitcoin reserve)\b/i,
    ],
    downPatterns: [
      /\b((sec|cftc|doj|treasury|finra|congress).*(crackdown|sue|lawsuit|enforcement|ban|restrict|reject).*(crypto|bitcoin|coinbase|stablecoin|defi|ethereum))\b/i,
    ],
    whenUp: [
      { etf: 'XLF', direction: 'bullish', rationale: 'Clearer US crypto rules open custody, brokerage, and fee flows for financials/fintech.' },
      { etf: 'XLK', direction: 'bullish', rationale: 'Regulatory clarity supports crypto-adjacent fintech and infrastructure tech.' },
    ],
    whenDown: [
      { etf: 'XLF', direction: 'bearish', rationale: 'Tighter crypto enforcement weighs on exchanges, brokerages, and fintechs.' },
    ],
  },
];

export function sectorForSymbol(symbol: string, explicitSector?: string | null): string | null {
  const sym = symbol.toUpperCase();
  if (SECTORS[sym]) return sym;
  if (TICKER_GRAPH[sym]) return TICKER_GRAPH[sym].sectorEtf;
  if (explicitSector) {
    const lower = explicitSector.toLowerCase();
    for (const def of Object.values(SECTORS)) {
      if (def.name.toLowerCase() === lower || def.etf.toLowerCase() === lower || lower.includes(def.name.toLowerCase())) {
        return def.etf;
      }
    }
  }
  return null;
}

export function extractWords(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9.+-]{2,}/g) ?? []).filter(
    w => !STOP_WORDS.has(w),
  );
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'are', 'was', 'were',
  'been', 'has', 'had', 'not', 'but', 'you', 'your', 'its', 'into', 'over', 'after', 'about',
  'more', 'than', 'says', 'said', 'new', 'report', 'news', 'market', 'markets', 'stock', 'stocks',
  'shares', 'today', 'week', 'month', 'year', 'what', 'why', 'how', 'when', 'who', 'all', 'out',
  'may', 'could', 'would', 'should', 'amid', 'after', 'before', 'under', 'above', 'below',
]);
