## ADDED Requirements

### Requirement: Ratio only after proof

Tare SHALL report an eating-out calorie ratio fitted from the weight trend only after a simulation with held-out data shows calibrated intervals that reach the precision bar within the history window, at several true ratios, while capping how often the fit reports "known" when it should not. With no tagged entries it SHALL report that it is learning and give no ratio.

#### Scenario: No tagged entries

- **WHEN** no entry is tagged as eating out
- **THEN** it reports learning and no ratio
