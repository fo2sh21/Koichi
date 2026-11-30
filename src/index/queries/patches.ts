export const JS_PATCH = String.raw`
(program (lexical_declaration (variable_declarator name: (identifier) @name) @definition.constant))
(program (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @name) @definition.constant)))
(program (variable_declaration (variable_declarator name: (identifier) @name) @definition.constant))
(program (lexical_declaration (variable_declarator value: (object (pair key: (property_identifier) @name) @definition.property))))
(program (export_statement declaration: (lexical_declaration (variable_declarator value: (object (pair key: (property_identifier) @name) @definition.property)))))
(field_definition property: (property_identifier) @name) @definition.field
(method_definition name: (_) @name) @definition.method
(export_statement value: [(arrow_function) (function_expression) (class)] @definition.default)
`;

export const TS_PATCH = String.raw`
(type_alias_declaration name: (type_identifier) @name) @definition.type
(enum_declaration name: (identifier) @name) @definition.enum
(program (lexical_declaration (variable_declarator name: (identifier) @name) @definition.constant))
(program (export_statement declaration: (lexical_declaration (variable_declarator name: (identifier) @name) @definition.constant)))
(program (variable_declaration (variable_declarator name: (identifier) @name) @definition.constant))
(program (lexical_declaration (variable_declarator value: (object (pair key: (property_identifier) @name) @definition.property))))
(program (export_statement declaration: (lexical_declaration (variable_declarator value: (object (pair key: (property_identifier) @name) @definition.property)))))
(public_field_definition name: (property_identifier) @name) @definition.field
(method_definition name: (_) @name) @definition.method
(property_signature name: (property_identifier) @name) @definition.property
(required_parameter (accessibility_modifier) pattern: (identifier) @name) @definition.field
(optional_parameter (accessibility_modifier) pattern: (identifier) @name) @definition.field
(export_statement value: [(arrow_function) (function_expression) (class)] @definition.default)
`;

export const PY_PATCH = String.raw`
(class_definition body: (block (expression_statement (assignment left: (identifier) @name) @definition.field)))
`;

export const JS_SCOPES = String.raw`
[(arrow_function) (function_expression) (generator_function)] @scope.anon
`;

export const PY_SCOPES = String.raw`
(lambda) @scope.anon
`;
