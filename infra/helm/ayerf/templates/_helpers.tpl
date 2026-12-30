{{- define "waitForPostgres" -}}
initContainers:
  - name: wait-for-postgres
    image: {{ .Values.images.postgres }}
    command:
      - sh
      - -ec
      - until pg_isready -t 2 -h postgres -d ayerf -U postgres; do sleep 2; done
{{- end }}
