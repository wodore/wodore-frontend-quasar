import 'core.just'

# ❓ Show help for the project tasks
[private]
help:
    @just-list project

# 🔧 Install dependencies (pnpm, frozen lockfile)
[default]
install:
    #! ./.shell-wrapper.sh
    header "Install dependencies"
    pnpm install --frozen-lockfile
    success "Dependencies installed"

# 🔢 Print the current project version
version:
    #! ./.shell-wrapper.sh
    node -p "require('./package.json').version"

# 🔄 Regenerate the API client (usage: just project gen-api source=staging — staging | local | prod)
gen-api source="staging":
    #! ./.shell-wrapper.sh
    header "Generate API client ({{source}})"
    case "{{source}}" in
    local)
        info "Target: local backend 127.0.0.1:8000 (must be running)"
        pnpm gen:api-local
        ;;
    staging)
        info "Target: staging hub.stg.wodore.com"
        node scripts/gen-api.mjs --base https://hub.stg.wodore.com
        ;;
    prod)
        info "Target: production api.wodore.com"
        pnpm gen:api
        ;;
    *)
        error "unknown source '{{source}}' — use staging, local or prod"
        exit 1
        ;;
    esac
    success "API client generated"

# 🎨 Generate the custom icon set
icons:
    #! ./.shell-wrapper.sh
    header "Icon set"
    pnpm gen:icons
    success "Icons generated"

# 🖼️ Generate favicons (icongenie)
favs:
    #! ./.shell-wrapper.sh
    header "Favicons"
    pnpm gen:favs
    success "Favicons generated"

# 🚀 Release chores: changelog + version bump + tag (interactive)
release *ARGS:
    #! ./.shell-wrapper.sh
    header "Release"
    pnpm release {{ARGS}}
