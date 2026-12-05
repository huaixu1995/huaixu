'use strict';

class PlatformAdapter {
  constructor(platform, options = {}) {
    if (new.target === PlatformAdapter) throw new Error('PlatformAdapter不能直接实例化');
    this.platform = String(platform || '').trim().toUpperCase();
    if (!this.platform) throw new Error('平台适配器必须声明平台标识');
    this.id = String(options.id || this.platform).trim().toLowerCase();
    this.label = String(options.label || this.platform);
    this.homeUrl = String(options.homeUrl || '');
    this.browserMode = options.browserMode === 'mobile' ? 'mobile' : 'desktop';
    this.allowedHosts = Object.freeze((options.allowedHosts || []).map((item) => String(item).toLowerCase()));
    this.contractVersion = String(options.contractVersion || 'UNSPECIFIED');
  }

  supports(urlText) {
    try {
      const target = new URL(urlText);
      if (!['http:', 'https:'].includes(target.protocol)) return false;
      const hostname = target.hostname.toLowerCase();
      return this.allowedHosts.some((allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`));
    } catch (_) { return false; }
  }

  assertSupported(urlText) {
    if (!this.supports(urlText)) throw new Error(`当前页面不属于${this.label}允许域名`);
    return urlText;
  }

  normalizeCandidate(candidate = {}) {
    return {
      ...candidate,
      platform: this.platform,
      rawPlatformEvidence: candidate.rawPlatformEvidence || null,
    };
  }

  searchUrl() { throw new Error('必须实现searchUrl'); }
  buildSearchInspectionScript() { throw new Error('必须实现buildSearchInspectionScript'); }
  buildSearchDomFingerprintScript() { throw new Error('必须实现buildSearchDomFingerprintScript'); }
  buildClickPriceSortScript() { throw new Error('必须实现buildClickPriceSortScript'); }
  buildScrollScript() { throw new Error('必须实现buildScrollScript'); }
  buildOpenSearchCandidateScript() { throw new Error('必须实现buildOpenSearchCandidateScript'); }
  buildPageStateInspectionScript() { throw new Error('必须实现buildPageStateInspectionScript'); }
  buildOpenSkuSelectorScript() { throw new Error('必须实现buildOpenSkuSelectorScript'); }
  buildDetailInspectionScript() { throw new Error('必须实现buildDetailInspectionScript'); }
  buildSelectSkuScript() { throw new Error('必须实现buildSelectSkuScript'); }
  assessDetail() { throw new Error('必须实现assessDetail'); }
  assessSearchCandidate() { throw new Error('必须实现assessSearchCandidate'); }
  sanitizeCandidateUrl() { throw new Error('必须实现sanitizeCandidateUrl'); }
  selectCandidatePool() { throw new Error('必须实现selectCandidatePool'); }
  dedupeCandidates() { throw new Error('必须实现dedupeCandidates'); }
  findRelocatedCandidate() { throw new Error('必须实现findRelocatedCandidate'); }
  assessCandidateEntry() { throw new Error('必须实现assessCandidateEntry'); }
  targetSkuCandidates(targetSku) { return [String(targetSku || '').trim()].filter(Boolean); }
}

module.exports = { PlatformAdapter };
