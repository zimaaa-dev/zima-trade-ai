// Optional stress-test state for testing Risk Firewall proximity alerts in real time
export let riskStressSimulation: {
  active: boolean;
  scenario: 'NONE' | 'SPREAD_SPIKE' | 'DRAWDOWN_WARNING' | 'MARGIN_PRESSURE' | 'CRITICAL_BREACH';
  activatedAt: number;
} = {
  active: false,
  scenario: 'NONE',
  activatedAt: 0,
};

export function setRiskStressSimulation(next: typeof riskStressSimulation): void {
  riskStressSimulation = next;
}
