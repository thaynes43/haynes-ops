# frozen_string_literal: true

require "json"

worker = JSON.parse(File.read("/work-model.json")).fetch("worker")

Setting.api_tokens_enabled = "1"
Setting.user_format = "firstname_lastname"

project = Project.create!(name: "Engineering fixture", identifier: "haynes-engineering",
                          workspace_type: :project, public: false, active: true,
                          enabled_module_names: %w[work_package_tracking])
Project.create!(name: "Hidden fixture", identifier: "hidden-fixture",
                workspace_type: :project, public: false, active: true,
                enabled_module_names: %w[work_package_tracking])
ProjectType.create!(project:, type: Type.order(:position).first!)

role = ProjectRole.create!(name: "Board writer", permissions: worker.fetch("permissions"))
source = User.create!(login: worker.fetch("login"), firstname: "Board", lastname: "Agent",
                      mail: "openproject-agent@example.invalid", status: :active, admin: false)
membership = source.members.build(project:)
membership.member_roles.build(role:)
membership.save!
Token::API.create!(user: source, token_name: "Board fixture",
                   value: Token::API.hash_function(ENV.delete("FIXTURE_AGENT_TOKEN")))
