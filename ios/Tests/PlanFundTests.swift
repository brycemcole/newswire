import Testing
@testable import Newswire

struct PlanFundTests {
    @Test func codesReadAsNames() {
        #expect(PlanFund.isCode("SP.500.INDEX.PL.CL.D"))
        #expect(!PlanFund.isCode("NVDA"))
        #expect(!PlanFund.isCode("BRK.B"))
        #expect(PlanFund.readable(in: "Core holding: SP.500.INDEX.PL.CL.D, SP.SMALL.CP.IND.CL.D") == "Core holding: S&P 500 Index Fund, Small Cap Index Fund")
        #expect(PlanFund.readable(in: "Direct holding: XX.NEW.FUND.Z") == "Direct holding: Plan fund")
    }
}
