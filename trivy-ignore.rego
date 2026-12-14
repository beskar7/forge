# Misconfigurations accepted by design, each for one object of the chart
# only, so the same checks still apply to everything else. Trivy cannot
# scope its ignore file to one Kubernetes object.
package trivy

import rego.v1

default ignore := false

# The Users page's access profile (ADR-0024) must bind roles to grant them.
# Its bind rules are limited by resourceNames to Forge's profile roles,
# which this check does not consider; scripts/check-chart.sh fails if a
# bind rule has no resourceNames.
ignore if {
	input.ID == "KSV-0050"
	regex.match(`^ClusterRole '[a-z0-9.-]*forge[a-z0-9.-]*-access' should not`, input.Message)
}

# The Users page's accounts profile (ADR-0024) updates the account file:
# get and update on that one Secret, by resourceNames.
ignore if {
	input.ID == "KSV-0113"
	regex.match(`^Role '[a-z0-9.-]*forge[a-z0-9.-]*-accounts' shouldn't`, input.Message)
}
