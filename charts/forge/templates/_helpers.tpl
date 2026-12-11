{{- define "forge.name" -}}
{{- .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "forge.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "forge.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/name: {{ include "forge.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: beskar7-forge
{{- end -}}

{{- define "forge.selector" -}}
app.kubernetes.io/name: {{ include "forge.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "forge.gatewayName" -}}{{ include "forge.fullname" . }}-gateway{{- end -}}
{{- define "forge.frontendName" -}}{{ include "forge.fullname" . }}-frontend{{- end -}}

{{- define "forge.serviceAccountName" -}}
{{- if .Values.gateway.serviceAccount.create -}}
{{- default (include "forge.gatewayName" .) .Values.gateway.serviceAccount.name -}}
{{- else -}}
{{- required "gateway.serviceAccount.name is required when serviceAccount.create is false" .Values.gateway.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* image renders registry/repository@digest or :tag. */}}
{{- define "forge.image" -}}
{{- $img := .image -}}
{{- $repo := $img.repository -}}
{{- with .root.Values.global.imageRegistry }}{{ $repo = printf "%s/%s" (trimSuffix "/" .) $repo }}{{ end -}}
{{- if $img.digest -}}
{{- printf "%s@%s" $repo $img.digest -}}
{{- else -}}
{{- printf "%s:%s" $repo (default .root.Chart.AppVersion $img.tag) -}}
{{- end -}}
{{- end -}}

{{/* publicUrl, validated: https only, no path. */}}
{{- define "forge.publicUrl" -}}
{{- $u := required "publicUrl is required (e.g. https://forge.example.com)" .Values.publicUrl | trimSuffix "/" -}}
{{- if not (hasPrefix "https://" $u) -}}
{{- fail "publicUrl must use https: session cookies are Secure and __Host- prefixed" -}}
{{- end -}}
{{- $u -}}
{{- end -}}

{{- define "forge.publicHost" -}}
{{- include "forge.publicUrl" . | trimPrefix "https://" | splitList "/" | first -}}
{{- end -}}

{{- define "forge.podSecurityContext" -}}
runAsNonRoot: true
seccompProfile:
  type: RuntimeDefault
{{- end -}}

{{- define "forge.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: [ALL]
{{- end -}}
