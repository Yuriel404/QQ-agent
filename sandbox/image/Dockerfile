FROM mcr.microsoft.com/dotnet/sdk:10.0-noble
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*
ENV DOTNET_CLI_HOME=/work \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1 \
    DOTNET_GENERATE_ASPNET_CERTIFICATE=false \
    DOTNET_PROCESSOR_COUNT=1 \
    DOTNET_CLI_USE_MSBUILD_SERVER=0 \
    NUGET_PACKAGES=/work/.nuget/packages
COPY --chmod=755 <<'EOF' /usr/local/bin/csrun
#!/bin/bash
set -eu
root=/usr/share/dotnet
refs=("$root"/packs/Microsoft.NETCore.App.Ref/10.*/ref/net10.0/*.dll)
args=()
for ref in "${refs[@]}"; do args+=("-r:$ref"); done
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
echo 'global using System; global using System.Linq; global using System.Collections.Generic;' > "$dir/usings.cs"
dotnet "$root"/sdk/10.*/Roslyn/bincore/csc.dll -nologo -out:"$dir/app.dll" "${args[@]}" "$dir/usings.cs" "$@"
echo '{"runtimeOptions":{"tfm":"net10.0","framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}' > "$dir/app.runtimeconfig.json"
dotnet "$dir/app.dll"
EOF
