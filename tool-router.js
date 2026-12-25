/**
 * Tool Router for UE5 MCP Bridge
 *
 * Classifies tools into three layers:
 * - Simple: pass through from Unreal unchanged (12 tools)
 * - Hidden: callable but never listed (9 tools)
 * - Mega: collapsed into unreal_ue router (7 tools)
 *
 * Token budget: 28 tools / ~30K tokens -> 16 tools / ~12K tokens
 */

// Simple tools: appear in list_tools with full schema
export const SIMPLE_TOOL_NAMES = new Set([
  "spawn_actor",
  "move_actor",
  "delete_actors",
  "set_property",
  "get_level_actors",
  "open_level",
  "asset_search",
  "asset_dependencies",
  "asset_referencers",
  "capture_viewport",
  "get_output_log",
  "blueprint_query",
]);

// Hidden tools: callable but never listed.
//
// task_* are async-queue plumbing the bridge drives internally (not meant for the model).
// The four script tools are a deliberate power-user FALLBACK — kept hidden in releases so the model
// reaches for the structured editor tools (the unreal_ue router + simple tools) instead of arbitrary
// scripts, and to keep the advertised tool list small. They stay callable by exact name; every
// execution is still gated C++-side by a deny-by-default permission dialog (ScriptPermissionDialog)
// plus a console denylist. To surface one to the model, move it to SIMPLE_TOOL_NAMES (or add a
// `scripting` domain to the router).
// SECURITY: run_console_command can launch Python (`py ...`) -> arbitrary code. Only un-hide it on
// trusted setups, and keep "Auto-approve script execution" OFF (Project Settings -> Unreal Claude).
export const HIDDEN_TOOL_NAMES = new Set([
  "task_submit",
  "task_status",
  "task_result",
  "task_list",
  "task_cancel",
  "execute_script",
  "cleanup_scripts",
  "get_script_history",
  "run_console_command",
]);

// Domain -> underlying Unreal tool name
export const DOMAIN_TOOL_MAP = {
  blueprint: "blueprint_modify",
  anim: "anim_blueprint_modify",
  character: "character",
  enhanced_input: "enhanced_input",
  material: "material",
  asset: "asset",
  widget: "widget",
  data: "data",
  niagara: "niagara",
  sequencer: "sequencer",
  pcg: "pcg",
  landscape: "landscape",
};

// Blueprint operations that route to "blueprint_query" instead of "blueprint_modify"
export const BLUEPRINT_QUERY_OPS = new Set([
  "list",
  "inspect",
  "get_graph",
  "get_nodes",
  "get_variables",
  "get_functions",
  "get_node_pins",
  "search_nodes",
  "find_references",
]);

// Character operations that route to "character_data" instead of "character".
// Names must match the Operation strings dispatched in MCPTool_CharacterData.cpp.
const CHARACTER_DATA_OPS = new Set([
  "create_character_data",
  "query_character_data",
  "get_character_data",
  "update_character_data",
  "create_stats_table",
  "query_stats_table",
  "add_stats_row",
  "update_stats_row",
  "remove_stats_row",
  "apply_character_data",
]);

/**
 * Resolve a router call to the underlying Unreal tool name.
 * @param {string} domain - e.g. "blueprint", "anim", "character"
 * @param {string} operation - e.g. "add_variable", "create_state_machine"
 * @returns {string|null} Underlying tool name, or null if domain unknown
 */
export function resolveUnrealTool(domain, operation) {
  if (!domain) return null;
  if (domain === "character" && CHARACTER_DATA_OPS.has(operation)) {
    return "character_data";
  }
  if (domain === "blueprint" && BLUEPRINT_QUERY_OPS.has(operation)) {
    return "blueprint_query";
  }
  return DOMAIN_TOOL_MAP[domain] ?? null;
}

/**
 * Classify a tool for list_tools filtering.
 * @param {string} toolName - raw Unreal tool name (no "unreal_" prefix)
 * @returns {"simple"|"hidden"|"mega"}
 */
export function classifyTool(toolName) {
  if (SIMPLE_TOOL_NAMES.has(toolName)) return "simple";
  if (HIDDEN_TOOL_NAMES.has(toolName)) return "hidden";
  return "mega";
}

// Reverse map: tool name → domain (built from DOMAIN_TOOL_MAP)
const TOOL_TO_DOMAIN = Object.fromEntries(
  Object.entries(DOMAIN_TOOL_MAP).map(([domain, tool]) => [tool, domain])
);
TOOL_TO_DOMAIN["character_data"] = "character"; // sub-route

/**
 * Categorize a tool for the unreal_status health check.
 * Uses the router classification + domain map for accurate grouping.
 * @param {string} toolName - raw Unreal tool name (no "unreal_" prefix)
 * @returns {string} Category name for status display
 */
export function categorizeToolForStatus(toolName) {
  const cls = classifyTool(toolName);
  if (cls === "mega") return TOOL_TO_DOMAIN[toolName] || "utility";
  if (cls === "hidden") return toolName.startsWith("task_") ? "task_queue" : "scripting";
  // Simple tools
  if (toolName.startsWith("asset_")) return "asset";
  if (toolName === "blueprint_query") return "blueprint";
  if (toolName === "open_level") return "level";
  if (toolName.includes("actor") || toolName === "spawn_actor" ||
      toolName === "move_actor" || toolName === "delete_actors" ||
      toolName === "set_property") return "actor";
  return "utility"; // capture_viewport, get_output_log
}

/**
 * Static MCP schema for the unreal_ue router tool.
 */
export const ROUTER_TOOL_SCHEMA = {
  name: "unreal_ue",
  description: [
    "Route a command to a domain-specific Unreal Editor tool.",
    "",
    'domain:"blueprint"',
    "  modify ops: create, add_variable, remove_variable, add_function,",
    "  remove_function, add_node, add_nodes, delete_node, connect_pins,",
    "  disconnect_pins, set_pin_value",
    "  query ops: list, inspect, get_graph, get_nodes, get_variables,",
    "  get_functions, get_node_pins, search_nodes, find_references",
    "  Modify requires blueprint_path. Query: list uses path_filter/type_filter/name_filter,",
    "  inspect/get_graph/get_nodes/get_variables/get_functions require blueprint_path.",
    "  get_node_pins requires blueprint_path + node_id.",
    "  search_nodes requires blueprint_path + query.",
    "  find_references requires blueprint_path + ref_name.",
    "  add_node uses node_type+node_params; positions are pos_x/pos_y scalars.",
    "  add_nodes per-node spec accepts type or node_type + params or node_params; connections accept",
    "  from_node/from_pin/to_node/to_pin OR source_node_id/source_pin/target_node_id/target_pin.",
    "  connect_pins/disconnect_pins/delete_node/add_node/set_pin_value optionally accept",
    "  graph_name + is_function_graph (default: event graph).",
    "  No explicit compile op — modify ops auto-compile.",
    "",
    'domain:"anim" (requires params.blueprint_path)',
    "  ops: get_info, get_state_machine, create_state_machine, add_state, remove_state,",
    "  set_entry_state, add_transition, remove_transition, set_transition_duration,",
    "  set_transition_priority, add_condition_node, delete_condition_node,",
    "  connect_condition_nodes, connect_to_result, connect_state_machine_to_output,",
    "  set_state_animation, find_animations, batch, get_transition_nodes,",
    "  inspect_node_pins, set_pin_default_value (or set_pin_value), add_comparison_chain,",
    "  validate_blueprint, get_state_machine_diagram, setup_transition_conditions,",
    "  add_variable, set_variable_default, remove_variable, compile, get_states, get_transitions, get_conduits",
    "  Variable ops use 'variable_name'/'variable_type' (NOT var_name/var_type).",
    "  state_machine accepts either the bound graph name or the node_id from get_info.",
    "  Position accepts BOTH position:{x,y} (canonical) and pos_x/pos_y scalars (matches blueprint domain).",
    "  delete_condition_node/inspect_node_pins/set_pin_default_value/connect_condition_nodes/",
    "  connect_to_result all need: state_machine + from_state + to_state + node_id.",
    "  set_state_animation needs: state_machine, state_name, animation_path; optional animation_type",
    "  (sequence|blendspace|blendspace1d|montage), parameter_bindings (object).",
    "  find_animations canonical filter is 'animation_filter' ('asset_type' deprecated to avoid bridge-wide alias collision).",
    "",
    'domain:"character" (key params: blueprint_path, character_name, asset_name, table_path)',
    "  ops: list_characters, get_character_info, get_movement_params, set_movement_params,",
    "  get_components, get_character_config, assign_anim_bp,",
    "  create_character_data, query_character_data, get_character_data, update_character_data,",
    "  create_stats_table, query_stats_table, add_stats_row, update_stats_row,",
    "  remove_stats_row, apply_character_data",
    "  get_character_config + assign_anim_bp need blueprint_path; assign_anim_bp also needs anim_blueprint_path.",
    "  Character data ops use asset_path; stats table ops use table_path (different asset types).",
    "  query_character_data optional filters: search_name (substring), search_tags (array).",
    "  list_characters returns 'total_found' (and 'total' as deprecated alias).",
    "",
    'domain:"enhanced_input" (key params: action_path/context_path for mutations, action_name/context_name for friendly lookup)',
    "  ops: create_input_action, create_mapping_context, add_mapping, remove_mapping,",
    "  add_trigger, add_modifier, query_context, query_action,",
    "  list_actions, list_contexts, get_action_info",
    "  Mutations + query_* canonical: action_path / context_path (full /Game/...).",
    "  query_action / query_context also accept action_name / context_name as alias.",
    "  get_action_info is the friendly-name variant of query_action.",
    "  create_input_action canonical 'action_name' (also accepts 'name'); create_mapping_context canonical 'context_name' (also accepts 'name').",
    "  list_actions / list_contexts: optional package_path (default /Game/), name_pattern, limit (1-1000, default 50).",
    "  create_input_action value_type accepts: Digital|Boolean|Bool, Axis1D|Float, Axis2D|Vector2D, Axis3D|Vector.",
    "",
    'domain:"material" (key params: material_path, actor_name, parent_material, asset_name)',
    "  ops: create_material_instance, set_material_parameters,",
    "  set_skeletal_mesh_material, set_actor_material, get_material_info",
    "  Canonical path key across the domain is 'material_path'.",
    "  set_material_parameters accepts 'material_instance_path' as deprecated alias.",
    "  get_material_info accepts 'asset_path' as deprecated alias.",
    "",
    'domain:"asset" (key params: asset_path, or asset_name+package_path for create)',
    "  ops: set_asset_property, save_asset, get_asset_info, list_assets,",
    "  duplicate, rename, delete, move, reimport",
    "  duplicate uses 'destination_path' (full target asset path).",
    "  move uses 'destination_directory' (asset name preserved); also accepts 'destination_path' as alias.",
    "  list_assets uses 'directory'; also accepts 'path_filter' as alias (matches asset_search).",
    "",
    'domain:"widget" (UMG Widget Blueprints; key params: widget_path, widget_name, widget_type, parent)',
    "  ops: create, get_tree, add_widget, set_widget, remove_widget",
    "  create needs asset_name (+ package_path, default /Game/UI; root_widget, default CanvasPanel).",
    "  add_widget needs widget_type (TextBlock, Button, Image, VerticalBox, HorizontalBox, Overlay, Border,",
    "  SizeBox, ScrollBox, ProgressBar, Slider, CheckBox, EditableTextBox, Spacer, CanvasPanel, or a Widget Blueprint path);",
    "  parent defaults to the root. text on a Button creates its TextBlock label.",
    "  Widget settings: text, font_size, color ({r,g,b,a} or '#RRGGBB'), visibility, is_variable, texture, percent,",
    "  properties ({PropertyName: 'value'}).",
    "  Slot in a CanvasPanel: position {x,y}, size {x,y}, anchors (preset like center/stretch/top_left or {min_x,..}),",
    "  alignment {x,y}, auto_size, z_order. Slot in boxes/overlay/border/button: padding, h_align, v_align, fill ('auto' or weight).",
    "  Call get_tree first on existing widgets to learn the names. Every change compiles the Widget Blueprint.",
    "",
    'domain:"data" (Data Tables and Data Assets of any struct/class; key params: table_path, asset_path, row_name, values)',
    "  ops: create_table, get_table, set_row, remove_row, rename_row,",
    "  create_data_asset, get_data_asset, set_data_asset",
    "  create_table needs asset_name + row_struct (FTableRowBase subclass or User Defined Struct path); package_path default /Game/Data.",
    "  create_data_asset needs asset_name + asset_class (UDataAsset/UPrimaryDataAsset subclass or Blueprint path), optional values.",
    "  set_row adds the row when missing (create_if_missing=false to refuse) and changes only the given columns.",
    "  values: {Column or Property: value}; value is Unreal text ('12.5', 'True', '(X=1,Y=2,Z=0)', '/Game/Path/Asset.Asset', enum name)",
    "  or a JSON number/bool/object/array. get_table (optional row_names, limit) / get_data_asset list names and types first.",
    "  For the character stats types prefer domain:'character'.",
    "",
    'domain:"niagara" (Niagara VFX; key params: system_path, actor_name, template, values)',
    "  ops: list_templates, create_system, get_parameters, set_parameters, spawn_system",
    "  list_templates lists engine System templates (or path_filter folder). create_system copies template into",
    "  package_path (default /Game/VFX) as asset_name. get/set_parameters: system_path changes the User parameter",
    "  defaults; actor_name overrides them on that level actor only. values: {Name or User.Name: value};",
    "  types: float, int, bool, vector2/3/4 ({x,y,z,w} or array), position, color ({r,g,b,a} or '#RRGGBB'), asset path.",
    "  spawn_system places a Niagara actor (system_path, location {x,y,z}, rotation, actor_name as label).",
    "",
    'domain:"sequencer" (Level Sequences; key params: sequence_path, actor_name; times in seconds)',
    "  ops: create_sequence, get_sequence, set_range, add_actor, remove_actor,",
    "  add_keyframes, add_camera_cut, place_in_level",
    "  create_sequence needs asset_name (+ package_path, default /Game/Cinematics; duration 5; fps 30). set_range: duration and/or fps.",
    "  add_keyframes keys: [{time, location {x,y,z}, rotation {pitch,yaw,roll}, scale {x,y,z}, visible, fov, focal_length, interpolation}];",
    "  interpolation cubic|linear|constant. Adds the actor when needed, keys only the given components and replaces a key at the same time.",
    "  Rotations interpolate as numbers (170 -> 190, not -170). fov for plain cameras, focal_length (mm) for CineCameraActor.",
    "  add_camera_cut shows the camera actor_name from 'time' on. place_in_level spawns the player actor (auto_play, default true).",
    "",
    'domain:"pcg" (PCG graphs; key params: graph_path, node, values, actor_name)',
    "  ops: create_graph, get_graph, list_node_types, add_node, set_node, remove_node,",
    "  connect, disconnect, spawn_volume, generate, cleanup, get_status",
    "  get_graph lists nodes, pins and edges; with 'node' it lists that node's settings. Call it before editing an existing graph.",
    "  add_node: node_type (from list_node_types, optional filter), title, values, position {x,y}. set_node: values and/or title.",
    "  values: {Setting: value} (Unreal text or JSON); 'Setting.Inner' for inner settings, e.g. a Static Mesh Spawner's",
    "  'MeshSelectorParameters.MeshEntries': '((Descriptor=(StaticMesh=/Game/Tree.Tree),Weight=1))'.",
    "  connect/disconnect: from_node, to_node, optional from_pin/to_pin (default first pin); 'input' and 'output' are the graph's own nodes.",
    "  spawn_volume: location, size {x,y,z} cm, actor_name (label). generate/cleanup/get_status use actor_name; generation is async.",
    "",
    'domain:"landscape" (material layers of a Landscape, not height; key params: layer, location, radius)',
    "  ops: get_info, get_weights, paint_layer",
    "  get_info lists bounds, layers and edit layers. actor_name only when there is more than one landscape.",
    "  paint_layer: layer + location {x,y} + radius (cm), or fill=true; strength 0-1, falloff 0-1 (default 0.5), erase, edit_layer.",
    "  create_layer_info=true creates the Layer Info asset a never painted layer needs (layer_info_path folder).",
    "",
    "Pass all domain-specific params inside the params object.",
  ].join("\n"),
  inputSchema: {
    type: "object",
    required: ["domain", "operation"],
    properties: {
      domain: {
        type: "string",
        description: "blueprint | anim | character | enhanced_input | material | asset | widget | data | niagara | sequencer | pcg | landscape",
      },
      operation: {
        type: "string",
        description: "The specific operation to perform within the domain",
      },
      params: {
        type: "object",
        description: "All domain-specific parameters as key-value pairs",
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
};
